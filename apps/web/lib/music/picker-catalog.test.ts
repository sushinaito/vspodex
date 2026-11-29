import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPickerCatalogCache, personalizePicker } from './picker-catalog';
import type { MusicTrackRow } from './queries';

const track = (id: string): MusicTrackRow => ({
  id, platform: 'youtube', platformVideoId: id, title: id,
  thumbnailUrl: null, durationSeconds: 123, isFavoriteChannel: false,
  channel: { id, slug: id, displayName: id, avatarUrl: null, accentColor: null, country: null },
});
afterEach(() => vi.useRealTimers());
describe('public picker catalog', () => {
  it('coalesces cold reads and refreshes moderation data after five minutes', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockResolvedValueOnce([track('a')]).mockResolvedValueOnce([]);
    const get = createPickerCatalogCache(load);
    const results = await Promise.all([get(), get(), get()]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(results[0]).toHaveLength(1);
    vi.advanceTimersByTime(299_999);
    expect(await get()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(await get()).toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('retries failed loads without serving expired data', async () => {
    vi.useFakeTimers();
    const load = vi.fn().mockResolvedValueOnce([track('a')])
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    const get = createPickerCatalogCache(load);
    await get();
    vi.advanceTimersByTime(300_000);
    await expect(get()).rejects.toThrow('offline');
    expect(await get()).toEqual([]);
  });
  it('isolates users and preserves database collation for ties and null ranks', () => {
    const publicRows = [track('a'), track('b'), track('c'), track('d')];
    const first = personalizePicker(publicRows, [
      { channelId: 'd', displayOrder: 0 }, { channelId: 'b', displayOrder: 0 },
      { channelId: 'c', displayOrder: null },
    ]);
    expect(first.map((r) => r.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(first.filter((r) => r.isFavoriteChannel).map((r) => r.id)).toEqual(['b', 'd', 'c']);
    first[0]!.channel.displayName = 'modified';
    const second = personalizePicker(publicRows, [{ channelId: 'a', displayOrder: 1 }]);
    expect(second.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(second[1]!.channel.displayName).toBe('b');
    expect(personalizePicker(publicRows, []).some((r) => r.isFavoriteChannel)).toBe(false);
    expect(publicRows.every((r) => !r.isFavoriteChannel)).toBe(true);
  });
});
