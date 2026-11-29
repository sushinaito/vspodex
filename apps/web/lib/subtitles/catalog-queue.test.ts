import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ execute: vi.fn(), cache: new Map<string, Promise<unknown>>() }));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<typeof import('@tsukimi/db')>(), getDb: () => ({ execute: state.execute }),
}));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => false }));
// Model a still-servable Next data-cache entry. A second origin request must
// read the job again, not reissue the first snapshot with a new CDN lifetime.
vi.mock('next/cache', () => ({ unstable_cache: (fn: (...args: unknown[]) => Promise<unknown>, keys: string[]) =>
  (...args: unknown[]) => {
    const key = JSON.stringify([keys, args]);
    if (!state.cache.has(key)) state.cache.set(key, fn(...args));
    return state.cache.get(key);
  },
}));
import { getSubtitleQueue } from './catalog';

beforeEach(() => { state.execute.mockReset(); state.cache.clear(); });
describe('subtitle queue origin freshness', () => {
  it('reads new progress and completion after the CDN expires instead of reusing stale data', async () => {
    const row = { platform: 'youtube', videoId: 'job-1', title: 'Working stream', slug: 'member',
      channelName: 'Member', stage: 'translating', pct: 15, updatedAt: '2026-09-14T00:00:00Z', total: 1 };
    state.execute.mockResolvedValueOnce([row]);
    expect((await getSubtitleQueue()).items[0]?.pct).toBe(15);
    state.execute.mockResolvedValueOnce([{ ...row, pct: 50, updatedAt: '2026-09-14T00:01:00Z' }]);
    expect((await getSubtitleQueue()).items[0]).toMatchObject({ pct: 50, updatedAt: '2026-09-14T00:01:00.000Z' });
    state.execute.mockResolvedValueOnce([]);
    expect(await getSubtitleQueue()).toMatchObject({ items: [], total: 0 });
    expect(state.execute).toHaveBeenCalledTimes(3);
  });
});
