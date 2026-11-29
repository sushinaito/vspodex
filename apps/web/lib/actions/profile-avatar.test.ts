import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ session: vi.fn(), update: vi.fn(), set: vi.fn(), where: vi.fn(), db: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: state.session }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.db }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({ cookies: vi.fn() }));
vi.mock('@/lib/cache/revalidate-public', () => ({ revalidatePublicPath: vi.fn() }));
import { updateProfileAction } from './profile';
beforeEach(() => {
  vi.clearAllMocks();
  state.session.mockResolvedValue({ profile: { id: 'owner', avatarUrl: 'https://legacy.test/avatar' } });
  state.db.mockReturnValue({ update: state.update }); state.update.mockReturnValue({ set: state.set }); state.set.mockReturnValue({ where: state.where }); state.where.mockResolvedValue(undefined);
});
function form(avatarUrl: string) { const fd = new FormData(); fd.set('displayName', 'Changed'); fd.set('avatarUrl', avatarUrl); return fd; }
it('rejects changed unsupported avatar before creating a database client', async () => {
  expect(await updateProfileAction(null, form('https://evil.test/avatar'))).toEqual({ ok: false, errorKey: 'profile.error.avatarHost' });
  expect(state.db).not.toHaveBeenCalled();
});
it.each(['https://legacy.test/avatar', '', 'https://cdn.discordapp.com/avatars/test.png'])('keeps unrelated edits possible and scopes %s to the session owner', async (url) => {
  expect(await updateProfileAction(null, form(url))).toEqual({ ok: true });
  expect(state.set).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'Changed', avatarUrl: url || null }));
  expect(new PgDialect().sqlToQuery(state.where.mock.calls[0]![0]).params).toEqual(['owner']);
  expect(state.update).toHaveBeenCalledOnce();
});
