import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ getDb: vi.fn(), locked: true, reads: [] as unknown[][], writes: [] as unknown[], select: vi.fn(), execute: vi.fn(), transaction: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.getDb }));
import { addBoundedPlaylistItem, createBoundedPlaylist, ensureDefaultPlaylist, importResolvedPlaylist } from './shared';
beforeEach(() => {
  vi.clearAllMocks(); state.locked = true; state.reads = []; state.writes = [];
  state.select.mockImplementation(() => {
    if (!state.locked) throw new Error('read without lock');
    const rows = state.reads.shift(); if (!rows) throw new Error('unexpected query');
    const query: Record<string, unknown> = {};
    for (const method of ['from', 'where', 'limit', 'orderBy']) query[method] = () => query;
    query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(rows).then(resolve);
    return query;
  });
  const tx = {
    select: state.select,
    execute: state.execute.mockImplementation(async () => [{ acquired: state.locked }]),
    insert: () => ({ values: (values: unknown) => {
      state.writes.push(values);
      const query = { onConflictDoNothing: () => query, returning: async () => [{ id: 'created' }] };
      return query;
    } }),
  };
  state.transaction.mockImplementation(async (fn: (db: typeof tx) => unknown) => fn(tx));
  // A root connection deliberately cannot allocate. All mutation work must use tx.
  state.getDb.mockReturnValue({ transaction: state.transaction, select: state.select });
});
const incoming = (type: 'music' | 'stream', ids = ['a', 'b', 'c']) => ({ playlistType: type, name: 'test', description: null, repeatMode: 'off' as const, shuffleEnabled: false, importSource: 'json' as const, target: { mode: 'append' as const, playlistId: 'owned' }, itemIds: ids });
describe('playlist allocation limits', () => {
  it.each(['music', 'stream'] as const)('rejects the 51st %s playlist but accepts an existing name', async (type) => {
    state.reads = [[], [{ n: 50, max: 49 }]];
    expect((await createBoundedPlaylist('user', type, 'new')).ok).toBe(false); expect(state.writes).toEqual([]);
    state.reads = [[{ id: 'existing' }]];
    expect(await createBoundedPlaylist('user', type, 'same')).toEqual({ ok: true, data: 'existing' });
  });
  it('creates at the last available slot under the transaction lock', async () => {
    state.reads = [[], [{ n: 49, max: 48 }]];
    expect(await createBoundedPlaylist('user', 'music', 'new')).toEqual({ ok: true, data: 'created' });
    expect(state.execute).toHaveBeenCalledOnce(); expect(state.writes).toHaveLength(1);
    expect(state.getDb).toHaveBeenCalledOnce();
  });
  it.each([['music', 200], ['stream', 50]] as const)('caps individual %s adds and preserves duplicate no-op', async (type, cap) => {
    state.reads = [[{ id: 'owned' }], [], [{ n: cap }]];
    expect((await addBoundedPlaylistItem('user', 'owned', type, 'new')).ok).toBe(false);
    expect(state.writes).toEqual([]);
    state.reads = [[{ id: 'owned' }], [{ id: 'same' }]];
    expect(await addBoundedPlaylistItem('user', 'owned', type, 'same')).toEqual({ ok: true, data: null });
    expect(state.writes).toEqual([]);
  });
  it.each([['music', 200], ['stream', 50]] as const)('bounds %s append using existing occupancy and counts skipped items', async (type, cap) => {
    state.reads = [[{ id: 'owned', name: 'old' }], [{ max: cap - 2 }], [{ id: 'a' }], [{ n: cap - 1 }]];
    const result = await importResolvedPlaylist('user', incoming(type));
    expect(result).toEqual({ ok: true, data: { playlistId: 'owned', name: 'old', imported: 1, skipped: 2 } });
    expect(state.writes).toHaveLength(1); expect(state.writes[0]).toHaveLength(1);
    expect(state.getDb).toHaveBeenCalledOnce();
  });
  it('rejects foreign/deleted and missing append targets without creating a playlist', async () => {
    state.reads = [[]];
    expect((await importResolvedPlaylist('user', incoming('music'))).ok).toBe(false);
    expect((await importResolvedPlaylist('user', { ...incoming('music'), target: { mode: 'append' } })).ok).toBe(false);
    expect(state.writes).toEqual([]);
  });
  it.each(['music', 'stream'] as const)('caps new %s imports', async (type) => {
    state.reads = [[{ n: 50, max: 49 }]];
    expect((await importResolvedPlaylist('user', { ...incoming(type), target: { mode: 'new' } })).ok).toBe(false);
    expect(state.writes).toEqual([]);
  });
  it('fails gracefully on lock contention before reads or writes', async () => {
    state.locked = false;
    expect((await createBoundedPlaylist('user', 'music', 'new')).ok).toBe(false);
    expect((await addBoundedPlaylistItem('user', 'owned', 'music', 'new')).ok).toBe(false);
    expect((await importResolvedPlaylist('user', incoming('music'))).ok).toBe(false);
    expect(state.select).not.toHaveBeenCalled(); expect(state.writes).toEqual([]);
  });
  it('rechecks default existence inside the lock to avoid allocating racing defaults', async () => {
    state.reads = [[], [{ id: 'raced' }], [{ id: 'raced' }]];
    expect(await ensureDefaultPlaylist('user', 'music', 'default')).toEqual({ id: 'raced' });
    expect(state.writes).toEqual([]);
  });
});
