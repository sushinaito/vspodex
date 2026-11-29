import { beforeEach, describe, expect, it, vi } from 'vitest';

// PR #1428 round 3. Failure mode: a cold isolate's first NEWS_DB read fails,
// the page renders its empty fallback, and the shared response cache serves
// that empty page to everyone for its TTL. Expected: the fallback withholds
// its response from the cache and is not kept as a snapshot, so the next
// request reads NEWS_DB again.
const env: { NEWS_DB?: unknown } = {};
const withhold = vi.fn();
vi.mock('server-only', () => ({}));
vi.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: () => ({ env }) }));
vi.mock('@/lib/cached-query', () => ({ cachedQuery: (fn: () => unknown) => fn }));
vi.mock('@/lib/db/build-time', () => ({ skipBuildTimeQuery: () => false }));
vi.mock('@/lib/db/native-web-context', () => ({ withholdNativeResponse: () => withhold() }));
vi.mock('./roster-store', () => ({
  getNewsRosterStore: () => ({ calendar: async () => [], streams: async () => [], storedRefs: async () => [] }),
}));

const item = {
  id: 'x-2107403342922338325', kind: 'merch', importance: 2, title: '{"en":"Desk calendar"}', summary: '{"en":"s"}', members: '[]',
  startsAt: null, endsAt: null, imageUrl: null, streamRef: null, lastPostedAt: '2026-10-08T00:00:00Z', official: 1,
};
const source = { itemId: item.id, statusId: '2107403342922338325', handle: 'Vspo77', postedAt: '2026-10-07T00:00:00Z', official: 1 };

beforeEach(() => { withhold.mockReset(); });

describe('getNewsPageData', () => {
  it('withholds a cold-start fallback from the shared cache and reads NEWS_DB again next time', async () => {
    let fail = true;
    const batch = vi.fn(async () => {
      if (fail) throw new Error('D1_ERROR: storage unavailable');
      return [{ success: true, results: [item], meta: { rows_written: 0 } }, { success: true, results: [source], meta: { rows_written: 0 } }];
    });
    env.NEWS_DB = { prepare: () => ({ bind: () => ({}) }), batch };
    const { getNewsPageData } = await import('./server');

    const fallback = await getNewsPageData('en');
    expect(fallback.items).toEqual([]);
    expect(withhold).toHaveBeenCalledTimes(1);

    fail = false;
    const recovered = await getNewsPageData('en');
    expect(recovered.items.map((i) => i.id)).toEqual([item.id]);
    expect(batch).toHaveBeenCalledTimes(2);
    expect(withhold).toHaveBeenCalledTimes(1);
  });
});
