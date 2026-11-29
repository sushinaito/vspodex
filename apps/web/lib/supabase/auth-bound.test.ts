import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTH_TIMEOUT_ERROR_CODE, AuthTimeoutError, SUPABASE_AUTH_TIMEOUT_MS,
  boundAuthCall, createAuthBudget, registerAuthBudget,
} from './auth-bound';
import { updateSession } from './middleware';

const never = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  const leaked = vi.getTimerCount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  expect(leaked).toBe(0);
});

describe('boundAuthCall', () => {
  it('rejects at the deadline, aborts the in-flight request, and refuses later attempts locally', async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    }));
    const { budget, fetch: bounded } = createAuthBudget();
    const client = {};
    registerAuthBudget(client, budget);

    let inFlight!: Promise<unknown>;
    const op = boundAuthCall(client, () => {
      // The SDK issues its request inside the bounded operation.
      inFlight = bounded('https://auth.example.test/user').then(() => 'ok', (e: unknown) => e);
      return never();
    }).then(() => 'ok', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(SUPABASE_AUTH_TIMEOUT_MS - 1);
    expect(budget.expired).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await op).toBeInstanceOf(AuthTimeoutError);
    expect(await inFlight).toBeInstanceOf(AuthTimeoutError);
    expect(budget.expired).toBe(true);
    expect(console.warn).toHaveBeenCalledOnce();

    // The SDK's retry would come next: answered locally, non-retryable, no network.
    const later = await bounded('https://auth.example.test/token');
    expect(later.status).toBe(408);
    expect(await later.json()).toMatchObject({ error_code: AUTH_TIMEOUT_ERROR_CODE });
    expect(vi.mocked(fetch)).toHaveBeenCalledOnce();
  });

  it('returns the operation result and releases the budget on success', async () => {
    const { budget } = createAuthBudget();
    const client = {};
    registerAuthBudget(client, budget);
    await expect(boundAuthCall(client, async () => 'user')).resolves.toBe('user');
    expect(budget.expired).toBe(false);
    expect(budget.controller).toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('follows an outer deadline silently, leaving the diagnostic to its owner', async () => {
    const { budget } = createAuthBudget();
    const client = {};
    registerAuthBudget(client, budget);
    const outer = new AbortController();
    const op = boundAuthCall(client, () => never(), { signal: outer.signal }).then(() => 'ok', (e: unknown) => e);
    outer.abort();
    expect(await op).toBeInstanceOf(AuthTimeoutError);
    expect(budget.expired).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('works without a registered budget (test doubles), bounding only the wait', async () => {
    const op = boundAuthCall({}, () => never()).then(() => 'ok', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(SUPABASE_AUTH_TIMEOUT_MS);
    expect(await op).toBeInstanceOf(AuthTimeoutError);
  });
});

describe('updateSession with the real Auth SDK', () => {
  it('completes within the budget when an expired-token refresh stalls, with one network attempt', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((_input: unknown, init?: RequestInit) => {
      calls += 1;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    }));
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54340');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'fixture-key');
    const expiresAt = Math.floor(Date.now() / 1000) - 3600;
    const jwt = [
      Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: '00000000-0000-4000-8000-000000000002', exp: expiresAt })).toString('base64url'),
      'fixture-signature',
    ].join('.');
    const session = {
      access_token: jwt, refresh_token: 'fixture-refresh', expires_at: expiresAt, expires_in: 3600,
      token_type: 'bearer', user: { id: '00000000-0000-4000-8000-000000000002' },
    };
    const cookie = 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url');
    const request = new NextRequest('http://localhost:3507/settings', { headers: { cookie: `sb-127-auth-token=${cookie}` } });

    const started = Date.now();
    const pending = updateSession(request);
    // The SDK's refresh backoff (200, 400, 800 ms…) would run for up to 30 s.
    await vi.advanceTimersByTimeAsync(SUPABASE_AUTH_TIMEOUT_MS + 5_000);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThanOrEqual(SUPABASE_AUTH_TIMEOUT_MS + 5_000);
    expect(calls).toBe(1);
    expect(console.warn).toHaveBeenCalledWith('[supabase-auth:timeout]', { deadlineMs: SUPABASE_AUTH_TIMEOUT_MS });
    // The SDK logs its own refresh failure (three lines for one attempt);
    // there is no further attempt to log.
    expect(vi.mocked(console.error).mock.calls.length).toBeLessThanOrEqual(3);
    // Let the SDK's now-refused retry chain drain so no timer leaks past the test.
    await vi.advanceTimersByTimeAsync(60_000);
  });
});
