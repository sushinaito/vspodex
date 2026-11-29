import { beforeEach, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/pg-proxy';
const state = vi.hoisted(() => ({ getDb: vi.fn(), query: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({ ...await original<object>(), getDb: state.getDb }));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => false }));
import { ANON_MUSIC_PICKER_USER_ID } from './local-pref';
const user = '00000000-0000-4000-8000-000000000001';
const row = (id: string, favorite: string | null = null) => [
  id, 'youtube', id, null, id, null, 120, id, id, id, null, null, null, favorite,
];
beforeEach(() => {
  vi.resetModules();
  state.query.mockReset();
  state.getDb.mockReturnValue(drizzle(state.query));
});
it('shares the public query and reads only each current user’s narrow favorites', async () => {
  const { listMusicTracksForPicker } = await import('./queries');
  state.query.mockResolvedValueOnce({ rows: [row('a'), row('b')] })
    .mockResolvedValueOnce({ rows: [['b', 0]] }).mockResolvedValueOnce({ rows: [] });
  expect((await listMusicTracksForPicker(user))[0]!.id).toBe('b');
  expect((await listMusicTracksForPicker(user))[0]!.id).toBe('a');
  expect((await listMusicTracksForPicker(ANON_MUSIC_PICKER_USER_ID)).every((r) => !r.isFavoriteChannel)).toBe(true);
  expect(state.query).toHaveBeenCalledTimes(3);
  const [query, params] = state.query.mock.calls[0]!;
  expect(query).not.toContain('user_favorite');
  expect(query).toContain('"performance"."review_status"');
  expect(query).toContain('"channel"."is_active"');
  expect(params).toContain(1001);
  expect(state.query.mock.calls[1]![1]).toContain(user);
});
it('retains SQL favorite-first ordering before LIMIT when the catalog exceeds 1000', async () => {
  const { listMusicTracksForPicker } = await import('./queries');
  state.query.mockResolvedValueOnce({ rows: Array.from({ length: 1001 }, (_, i) => row(String(i))) })
    .mockResolvedValueOnce({ rows: [row('favorite-outside-public-cap', 'fav')] });
  const result = await listMusicTracksForPicker(user);
  expect(result[0]!.id).toBe('favorite-outside-public-cap');
  expect(result[0]!.isFavoriteChannel).toBe(true);
  expect(state.query.mock.calls[1]![0]).toContain('"user_favorite"."display_order" asc nulls last');
  expect(state.query.mock.calls[1]![1]).toContain(1000);
  expect(await listMusicTracksForPicker(ANON_MUSIC_PICKER_USER_ID)).toHaveLength(1000);
  expect(state.query).toHaveBeenCalledTimes(2);
});
