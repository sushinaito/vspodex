import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  getSession: vi.fn(),
  consume: vi.fn(),
  headers: vi.fn(),
}));

vi.mock('@tsukimi/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tsukimi/db')>();
  return {
    ...actual,
    getDb: () => ({ execute: mocks.execute }),
  };
});

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/security/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/security/rate-limit')>();
  return { ...actual, consume: mocks.consume };
});
vi.mock('next/headers', () => ({ headers: mocks.headers }));

import { submitFeedbackAction } from './feedback';
import {
  FEEDBACK_RATE_LIMIT,
  FEEDBACK_RATE_WINDOW_MS,
  MAX_ANON_FEEDBACK_PER_DAY,
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_PER_IP,
  MAX_FEEDBACK_PER_PROFILE,
  MAX_FEEDBACK_TOTAL,
} from '@/lib/feedback';

const source = readFileSync(fileURLToPath(new URL('./feedback.ts', import.meta.url)), 'utf8');
const profile = { id: '12ca7634-5990-48bf-9fb7-fb363d5318dc' };
const IP = '203.0.113.9';

function form(
  over: { category?: string; body?: string; website?: string; pagePath?: string } = {},
): FormData {
  const fd = new FormData();
  fd.set('category', over.category ?? 'bug');
  fd.set('body', over.body ?? 'The live tile stayed stale after AutoRefresh.');
  if (over.website != null) fd.set('website', over.website);
  if (over.pagePath != null) fd.set('pagePath', over.pagePath);
  return fd;
}

function lastQuery() {
  const fragment = mocks.execute.mock.calls[0]?.[0] as Parameters<PgDialect['sqlToQuery']>[0];
  return new PgDialect().sqlToQuery(fragment);
}

describe('submitFeedbackAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ profile });
    mocks.consume.mockReturnValue({ allowed: true });
    mocks.headers.mockResolvedValue(
      new Headers({ 'x-real-ip': IP, 'user-agent': 'Mozilla/5.0 (test)' }),
    );
    mocks.execute.mockResolvedValue([{ inserted: true }]);
  });

  // A refused write (a database outage, or the read-only freeze of the D1
  // cutover) must come back as an error state: the sidebar dialog renders in
  // the root layout, where a thrown action reaches global-error and replaces
  // the whole app for an anonymous visitor.
  it('answers a failed insert with an error state instead of throwing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.execute.mockRejectedValue(new Error('Failed query: INSERT … params: The live tile stayed stale after AutoRefresh.', { cause: Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' }) }));
    await expect(submitFeedbackAction(null, form())).resolves.toEqual({ ok: false, errorKey: 'settings.feedbackErrorUnavailable' });
    mocks.getSession.mockResolvedValue(null);
    await expect(submitFeedbackAction(null, form())).resolves.toEqual({ ok: false, errorKey: 'settings.feedbackErrorUnavailable' });
    expect(error).toHaveBeenCalledTimes(2);
    // Only the database code is logged: drizzle's message carries the query
    // parameters (the visitor's text and sender hash).
    expect(JSON.stringify(error.mock.calls)).not.toContain('The live tile stayed stale');
    expect(error.mock.calls[0]).toEqual(['[feedback] submit failed', { code: '25006' }]);
    error.mockRestore();
  });

  // Next's control flow (redirect/notFound) works by throwing: it must escape
  // the catch untouched and must not be logged as a failed submission.
  it('lets a redirect or notFound thrown during submission escape, unlogged', async () => {
    const { redirect, notFound } = await import('next/navigation');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const raise of [() => redirect('/login'), () => notFound()]) {
      let signal: unknown;
      try { raise(); } catch (thrown) { signal = thrown; }
      mocks.getSession.mockRejectedValueOnce(signal);
      await expect(submitFeedbackAction(null, form())).rejects.toBe(signal);
    }
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('answers a failed session load, and a failure without a code, with the error state', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getSession.mockRejectedValueOnce(new Error('auth unavailable'));
    await expect(submitFeedbackAction(null, form())).resolves.toEqual({ ok: false, errorKey: 'settings.feedbackErrorUnavailable' });
    expect(error).toHaveBeenLastCalledWith('[feedback] submit failed', { code: null });
    expect(mocks.execute).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('does not revalidate any path after a write', () => {
    expect(source).not.toMatch(/from\s+['"]next\/cache['"]/);
    expect(source).not.toMatch(/\brevalidate(Path|Tag)\s*\(/);
  });

  it('rejects unknown categories and empty bodies before any session, limiter or database work', async () => {
    await expect(submitFeedbackAction(null, form({ category: 'spam' }))).resolves.toEqual({
      ok: false,
      errorKey: 'settings.feedbackErrorInvalid',
    });
    await expect(submitFeedbackAction(null, form({ body: '   ' }))).resolves.toEqual({
      ok: false,
      errorKey: 'settings.feedbackErrorInvalid',
    });
    await expect(
      submitFeedbackAction(null, form({ body: 'a'.repeat(MAX_FEEDBACK_BODY_LENGTH + 1) })),
    ).resolves.toEqual({
      ok: false,
      errorKey: 'settings.feedbackErrorInvalid',
    });
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('answers a filled honeypot with a quiet success and no database work', async () => {
    await expect(submitFeedbackAction(null, form({ website: 'https://spam.example' }))).resolves.toEqual({
      ok: true,
    });
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('keys the per-minute limiter by profile when signed in', async () => {
    mocks.consume.mockReturnValueOnce({ allowed: false });

    await expect(submitFeedbackAction(null, form())).resolves.toEqual({
      ok: false,
      errorKey: 'settings.feedbackErrorRateLimited',
    });
    expect(mocks.consume).toHaveBeenCalledWith(
      `product-feedback:${profile.id}`,
      FEEDBACK_RATE_LIMIT,
      FEEDBACK_RATE_WINDOW_MS,
    );
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('keys the per-minute limiter by client address when signed out', async () => {
    mocks.getSession.mockResolvedValueOnce({ profile: null });

    await expect(submitFeedbackAction(null, form())).resolves.toEqual({ ok: true });
    expect(mocks.consume).toHaveBeenCalledWith(
      `product-feedback:ip:${IP}`,
      FEEDBACK_RATE_LIMIT,
      FEEDBACK_RATE_WINDOW_MS,
    );
  });

  it('inserts a signed-in row in one statement gated by the profile and table ceilings', async () => {
    await expect(submitFeedbackAction(null, form())).resolves.toEqual({ ok: true });

    expect(mocks.execute).toHaveBeenCalledOnce();
    const query = lastQuery();
    expect(query.sql).toContain('INSERT INTO user_feedback');
    expect(query.sql).toContain('(SELECT count(*) FROM user_feedback) AS total_rows');
    expect(query.sql).toContain('usage.profile_total <');
    expect(query.sql).not.toContain('usage.sender_total <');
    expect(query.params).toContain(profile.id);
    expect(query.params).toContain(MAX_FEEDBACK_PER_PROFILE);
    expect(query.params).toContain(MAX_FEEDBACK_TOTAL);
  });

  it('inserts an anonymous row with a hashed sender, never the raw address', async () => {
    mocks.getSession.mockResolvedValueOnce({ profile: null });

    await expect(
      submitFeedbackAction(null, form({ pagePath: '/ja/watch/youtube/abc' })),
    ).resolves.toEqual({ ok: true });

    const query = lastQuery();
    expect(query.sql).toContain('usage.sender_total <');
    expect(query.sql).toContain('usage.anon_day <');
    expect(query.params).toContain(MAX_FEEDBACK_PER_IP);
    expect(query.params).toContain(MAX_ANON_FEEDBACK_PER_DAY);
    expect(query.params).toContain('/ja/watch/youtube/abc');
    expect(query.params).toContain('Mozilla/5.0 (test)');
    expect(query.params).not.toContain(IP);
    // Two placeholders carry the (null) profile id: the usage count and the insert.
    expect(query.params.filter((p) => p === null).length).toBeGreaterThanOrEqual(2);
  });

  it('drops an off-site page path instead of storing it', async () => {
    mocks.getSession.mockResolvedValueOnce({ profile: null });

    await submitFeedbackAction(null, form({ pagePath: 'https://evil.example/phish' }));
    expect(lastQuery().params).not.toContain('https://evil.example/phish');
  });

  it('reports the matching limit message when a ceiling refuses the write', async () => {
    mocks.execute.mockResolvedValueOnce([{ inserted: false }]);
    await expect(submitFeedbackAction(null, form())).resolves.toEqual({
      ok: false,
      errorKey: 'settings.feedbackErrorLimitReached',
    });

    mocks.getSession.mockResolvedValueOnce({ profile: null });
    mocks.execute.mockResolvedValueOnce([{ inserted: false }]);
    await expect(submitFeedbackAction(null, form())).resolves.toEqual({
      ok: false,
      errorKey: 'settings.feedbackErrorAnonLimitReached',
    });
  });
});
