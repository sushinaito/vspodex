import { beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({
  entries: [] as Array<{ key: string; opts: { revalidate?: number | false; tags?: string[] }; run: ReturnType<typeof vi.fn> }>,
}));
vi.mock('@/lib/cached-query', () => ({
  cachedQuery: (_cb: unknown, keyParts: string[], opts: { revalidate?: number | false; tags?: string[] }) => {
    const run = vi.fn();
    cache.entries.push({ key: keyParts.join('/'), opts, run });
    return run;
  },
}));

import {
  LIVE_REVALIDATE_SECONDS,
  TOTALS_REVALIDATE_SECONDS,
  listCategoryDirectory,
  mergeCategoryDirectory,
  type CategoryTotals,
  type LiveCategoryTile,
} from './category-directory';

const entry = (key: string) => cache.entries.find((e) => e.key === key)!;
const totals = (rows: Array<Partial<CategoryTotals['rows'][number]> & { key: string }>): CategoryTotals => ({
  rows: rows.map((r) => ({ label: r.key, streams: 0, lastAt: null, boxArtUrl: null, thumbs: [], ...r })),
});
const channel = (id: string) => ({ id, slug: id, displayName: id, avatarUrl: null, accentColor: null });
function tile(kind: 'game' | 'type', key: string, over: Partial<LiveCategoryTile> & { channels?: string[] } = {}): LiveCategoryTile {
  const channels = over.channels ?? ['c1'];
  return {
    kind,
    key,
    label: kind === 'game' ? key : null,
    live: channels.length,
    lastAt: null,
    candidates: channels.slice(0, 8).map((c) => ({ channel: channel(c), thumbnailUrl: `https://thumb.test/${c}` })),
    ...over,
  };
}

describe('category directory cache lifetimes', () => {
  it('revalidates all-time totals hourly without the streams tag', () => {
    for (const key of ['category-directory-games-v2', 'category-directory-types-v2']) {
      expect(entry(key).opts).toEqual({ revalidate: TOTALS_REVALIDATE_SECONDS });
    }
    expect(TOTALS_REVALIDATE_SECONDS).toBe(3600);
  });

  it('keeps only the live overlay on the per-poll streams tag', () => {
    expect(entry('category-directory-live-v2').opts).toEqual({ revalidate: LIVE_REVALIDATE_SECONDS, tags: ['streams'] });
    expect(cache.entries).toHaveLength(3);
  });

  it('awaits the three cache reads one at a time', async () => {
    const order: string[] = [];
    let inFlight = 0;
    for (const e of cache.entries) {
      e.run.mockReset().mockImplementation(async () => {
        inFlight++;
        expect(inFlight).toBe(1);
        order.push(e.key);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return e.key.includes('live') ? [] : { rows: [] };
      });
    }
    await expect(listCategoryDirectory()).resolves.toEqual([]);
    expect(order).toEqual(['category-directory-games-v2', 'category-directory-types-v2', 'category-directory-live-v2']);
  });
});

describe('mergeCategoryDirectory', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('takes stream counts from the snapshot and live counts, channels and last activity from the overlay', () => {
    const live = tile('game', 'apex', { channels: ['a', 'b', 'c'], lastAt: '2026-09-28T06:30:00.000Z' });
    const [row] = mergeCategoryDirectory(
      totals([{ key: 'apex', label: 'Apex Legends', streams: 10, lastAt: '2026-09-27T00:00:00.000Z' }]),
      totals([]),
      [live],
    );
    expect(row).toMatchObject({ key: 'game:apex', label: 'Apex Legends', streams: 10, live: 3, lastAt: '2026-09-28T06:30:00.000Z' });
    expect(row!.liveChannels.map((c) => c.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the later last activity whichever snapshot is newer', () => {
    const [row] = mergeCategoryDirectory(
      totals([{ key: 'apex', streams: 10, lastAt: '2026-09-28T07:00:00.000Z' }]),
      totals([]),
      [tile('game', 'apex', { lastAt: '2026-09-28T06:30:00.000Z' })],
    );
    expect(row!.lastAt).toBe('2026-09-28T07:00:00.000Z');
  });

  it('creates a tile for a category whose first stream is live now, labelled by the database', () => {
    const [row] = mergeCategoryDirectory(totals([]), totals([]), [
      tile('game', 'new game', { label: 'New Game', channels: ['a', 'b', 'c'], lastAt: '2026-09-28T05:00:00.000Z' }),
    ]);
    expect(row).toMatchObject({
      key: 'game:new game', label: 'New Game', value: 'New Game', streams: 3, live: 3,
      lastAt: '2026-09-28T05:00:00.000Z', boxArtUrl: null,
      thumbs: ['https://thumb.test/a', 'https://thumb.test/b', 'https://thumb.test/c'],
    });
  });

  it('keeps box art and totals thumbnails, borrowing live ones only for an art-less tile without any', () => {
    const rows = mergeCategoryDirectory(
      totals([
        { key: 'art', boxArtUrl: 'https://art.test/{width}x{height}.jpg', streams: 9 },
        { key: 'mosaic', thumbs: ['https://old.test/1'], streams: 8 },
        { key: 'tail', streams: 7 },
      ]),
      totals([]),
      ['art', 'mosaic', 'tail'].map((k) => tile('game', k, { channels: [k] })),
    );
    expect(rows.map((r) => [r.key, r.thumbs])).toEqual([
      ['game:art', []],
      ['game:mosaic', ['https://old.test/1']],
      ['game:tail', ['https://thumb.test/tail']],
    ]);
  });

  it('shows at most three distinct channels from the eight newest live streams', () => {
    const live = tile('game', 'g', { channels: ['a', 'a', 'b', 'a', 'b', 'a', 'b', 'a'], live: 9 });
    const [row] = mergeCategoryDirectory(totals([{ key: 'g', streams: 9 }]), totals([]), [live]);
    expect(row!.liveChannels.map((c) => c.id)).toEqual(['a', 'b']);
    expect(row!.live).toBe(9);
  });

  it('orders games then types by live count and streams, and drops unknown type keys', () => {
    const rows = mergeCategoryDirectory(
      totals([{ key: 'big', streams: 100 }, { key: 'small', streams: 1 }]),
      totals([{ key: 'chat', streams: 50 }, { key: 'not-a-type', streams: 99 }, { key: 'karaoke', streams: 60 }]),
      [tile('game', 'small'), tile('type', 'chat'), tile('type', 'freechat'), tile('type', 'not-a-type')],
    );
    expect(rows.map((r) => [r.key, r.live, r.streams])).toEqual([
      ['game:small', 1, 1], ['game:big', 0, 100],
      ['type:chat', 1, 50], ['type:freechat', 1, 1], ['type:karaoke', 0, 60],
    ]);
    expect(rows.find((r) => r.key === 'type:freechat')).toMatchObject({ kind: 'type', thumbs: [], label: expect.any(String) });
  });
});
