import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ current: null as null | { roles: string[] } }));
const getDb = vi.hoisted(() => vi.fn(() => {
  throw new Error('database must not be reached');
}));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: vi.fn() }));
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({
  getSession: async () => session.current,
  isAdmin: (s: { roles: string[] } | null) => !!s?.roles.includes('admin'),
}));
vi.mock('@tsukimi/db', async (original) => ({ ...(await original<typeof import('@tsukimi/db')>()), getDb }));

const { deleteReleaseNoteAction, saveReleaseNoteAction } = await import('./actions');

const input = { releaseDate: '2026-09-30', publish: true, items: [{ kind: 'new', text: { ja: 'テスト' } }] };

describe('release note actions', () => {
  beforeEach(() => {
    session.current = null;
    getDb.mockClear();
    vi.unstubAllEnvs();
    vi.stubEnv('RELEASE_NOTES_EDITABLE', '1');
  });

  it('refuses writes where editing is disabled (staging shares the table, not the cache)', async () => {
    session.current = { roles: ['admin'] };
    vi.stubEnv('RELEASE_NOTES_EDITABLE', '');
    vi.stubEnv('NODE_ENV', 'production');
    expect(await saveReleaseNoteAction(input)).toMatchObject({ ok: false, error: expect.stringContaining('only in production') });
    expect(await deleteReleaseNoteAction('0f8fad5b-d9cb-469f-a165-70867728950e')).toMatchObject({ ok: false, error: expect.stringContaining('only in production') });
    expect(getDb).not.toHaveBeenCalled();
  });

  it('refuses non-admins without touching the database', async () => {
    expect(await saveReleaseNoteAction(input)).toEqual({ ok: false, error: 'Not authorized.' });
    session.current = { roles: ['moderator'] };
    expect(await deleteReleaseNoteAction('0f8fad5b-d9cb-469f-a165-70867728950e')).toEqual({ ok: false, error: 'Not authorized.' });
    expect(getDb).not.toHaveBeenCalled();
  });

  it('rejects malformed ids and invalid releases before any write', async () => {
    session.current = { roles: ['admin'] };
    expect(await saveReleaseNoteAction({ ...input, id: "1' OR '1'='1" })).toEqual({ ok: false, error: 'Unknown release.' });
    const bad = await saveReleaseNoteAction({ ...input, items: [{ kind: 'new', text: {}, links: [{ href: 'https://evil.example', label: { en: 'x' } }] }] });
    expect(bad.ok).toBe(false);
    expect(await saveReleaseNoteAction({ ...input, items: [] })).toMatchObject({ ok: false, error: expect.stringContaining('Add at least one item') });
    expect(getDb).not.toHaveBeenCalled();
  });

  it('refuses a release too large for the database before writing', async () => {
    session.current = { roles: ['admin'] };
    // Every visible limit respected: 30 items × 4 languages × 600 characters.
    const full = 'あ'.repeat(600);
    const items = Array.from({ length: 30 }, () => ({
      kind: 'new',
      text: { en: full, ja: full, 'zh-Hant': full, 'zh-Hans': full },
    }));
    expect(await saveReleaseNoteAction({ ...input, items })).toMatchObject({ ok: false, error: expect.stringContaining('too large') });
    expect(getDb).not.toHaveBeenCalled();
  });

  it.each([
    ['insert', undefined],
    ['update', '0f8fad5b-d9cb-469f-a165-70867728950e'],
  ])('reports a date that another save claimed after the pre-check (%s)', async (_path, id) => {
    session.current = { roles: ['admin'] };
    // Both pre-checks saw no clash; the unique constraint rejects the write.
    const conflict = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: 'release_note_release_date_key' }),
    });
    getDb.mockImplementation(() => fakeDb({ clash: [], write: () => Promise.reject(conflict) }) as never);
    expect(await saveReleaseNoteAction({ ...input, id })).toEqual({ ok: false, error: 'A release for 2026-09-30 already exists.' });
  });

  it('turns the database size check into the same actionable message', async () => {
    session.current = { roles: ['admin'] };
    const tooBig = Object.assign(new Error('check'), { code: '23514', constraint_name: 'release_note_items_size_check' });
    getDb.mockImplementation(() => fakeDb({ clash: [], write: () => Promise.reject(tooBig) }) as never);
    expect(await saveReleaseNoteAction(input)).toMatchObject({ ok: false, error: expect.stringContaining('too large') });
  });
});

/** Minimal Drizzle-shaped chain: the clash SELECT resolves, writes use `write`. */
function fakeDb({ clash, write }: { clash: unknown[]; write: () => Promise<unknown> }) {
  const chain = (result: () => Promise<unknown>): unknown =>
    new Proxy(() => {}, {
      get: (_t, prop) => (prop === 'then' ? (ok: never, bad: never) => result().then(ok, bad) : () => chain(result)),
      apply: () => chain(result),
    });
  return { select: () => chain(async () => clash), insert: () => chain(write), update: () => chain(write) };
}
