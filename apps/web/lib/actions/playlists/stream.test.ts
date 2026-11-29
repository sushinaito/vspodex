import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
const state = vi.hoisted(() => ({ session: vi.fn(), db: vi.fn(), owned: vi.fn(), first: vi.fn(), ensure: vi.fn(), reorder: vi.fn(), limit: vi.fn(), where: vi.fn(), del: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.db }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ getSession: state.session }));
vi.mock('@/lib/i18n-server', () => ({ getRequestLocale: async () => 'en' }));
vi.mock('./shared', async (original) => ({ ...await original<object>(), getOwnedPlaylist: state.owned, findFirstPlaylist: state.first, ensureDefaultPlaylist: state.ensure, updateItemOrder: state.reorder }));
import { clearStreamPlaylistAction, listStreamPlaylistAction, reorderStreamPlaylistAction } from './stream';
const id = '00000000-0000-4000-8000-000000000002';
const streamId = '00000000-0000-4000-8000-000000000003';
const dialect = new PgDialect();
beforeEach(() => {
  vi.resetAllMocks();
  state.session.mockResolvedValue({ profile: { id: 'owner' } });
  state.owned.mockResolvedValue({ id });
  state.first.mockResolvedValue({ id: 'default' });
  state.ensure.mockResolvedValue({ id: 'default' });
  state.limit.mockResolvedValue([]);
  const query: Record<string, unknown> = {};
  for (const method of ['from', 'innerJoin', 'orderBy']) query[method] = () => query;
  query.where = state.where.mockReturnValue(query);
  query.limit = state.limit;
  state.db.mockReturnValue({ select: () => query, delete: () => ({ where: state.del }) });
});
describe('custom stream playlist actions', () => {
  it('loads only the owned stream playlist, excludes hidden streams, and caps the SQL read at 50', async () => {
    expect(await listStreamPlaylistAction(id)).toEqual({ ok: true, data: [] });
    expect(state.owned).toHaveBeenCalledWith('owner', id, 'stream');
    expect(state.ensure).not.toHaveBeenCalled();
    expect(state.limit).toHaveBeenCalledWith(50);
    const query = dialect.sqlToQuery(state.where.mock.calls[0]![0] as SQL);
    expect(query.sql).toContain('"user_playlist_item"."playlist_id"');
    expect(query.sql).toContain('"stream"."is_hidden"');
    expect(query.params).toEqual([id, false]);
  });
  it('keeps no-argument reads on the default list', async () => {
    await listStreamPlaylistAction();
    expect(state.ensure).toHaveBeenCalledWith('owner', 'stream', expect.any(String));
    expect(state.owned).not.toHaveBeenCalled();
  });
  it.each(['bad-id', ''])('rejects malformed explicit targets %j instead of falling back to the default list', async (bad) => {
    expect((await listStreamPlaylistAction(bad)).ok).toBe(false);
    expect((await clearStreamPlaylistAction(bad)).ok).toBe(false);
    expect((await reorderStreamPlaylistAction([streamId], bad)).ok).toBe(false);
    expect(state.db).not.toHaveBeenCalled();
    expect(state.first).not.toHaveBeenCalled();
  });
  it('does not read or change foreign, missing, or non-stream playlists', async () => {
    state.owned.mockResolvedValue(null);
    expect((await listStreamPlaylistAction(id)).ok).toBe(false);
    await clearStreamPlaylistAction(id);
    await reorderStreamPlaylistAction([streamId], id);
    expect(state.limit).not.toHaveBeenCalled();
    expect(state.del).not.toHaveBeenCalled();
    expect(state.reorder).not.toHaveBeenCalled();
  });
  it('rejects signed-out reads and mutations', async () => {
    state.session.mockResolvedValue(null);
    expect((await listStreamPlaylistAction(id)).ok).toBe(false);
    expect((await clearStreamPlaylistAction(id)).ok).toBe(false);
    expect((await reorderStreamPlaylistAction([streamId], id)).ok).toBe(false);
    expect(state.owned).not.toHaveBeenCalled();
  });
  it('clears and reorders the selected list without resolving Play Later', async () => {
    await clearStreamPlaylistAction(id);
    expect(dialect.sqlToQuery(state.del.mock.calls[0]![0] as SQL).params).toEqual([id]);
    await reorderStreamPlaylistAction([streamId], id);
    expect(state.reorder).toHaveBeenCalledWith(id, 'stream_id', [streamId]);
    expect(state.first).not.toHaveBeenCalled();
  });
  it('rejects oversized reorder requests before querying', async () => {
    expect((await reorderStreamPlaylistAction(Array(51).fill(streamId), id)).ok).toBe(false);
    expect(state.owned).not.toHaveBeenCalled();
  });
});
