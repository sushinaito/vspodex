// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ execute: vi.fn(), highlights: vi.fn() }));
vi.mock('@tsukimi/db', async (original) => ({
  ...await original<object>(), getDb: () => ({ execute: db.execute }),
}));
vi.mock('@/lib/chat/queries', async (original) => ({
  ...await original<object>(), getStreamChatHighlights: db.highlights,
}));
import { getStreamMonitorSeries } from '@/lib/chat/queries';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';
import { STREAM_STATUS_EVENT } from '@/components/stream-live-state';
import { ChatHighlights } from './_chat-highlights';
import type { ChatHighlightsPanel } from './_chat-highlights-panel';

type PanelProps = Parameters<typeof ChatHighlightsPanel>[0];
const now = new Date('2026-09-22T07:00:00Z').getTime();
const start = new Date(now - 3600_000);
const data: NonNullable<PanelProps['data']> = {
  fetchedAtMs: now,
  state: { status: 'active', mode: 'live', totalMessagesSeen: 10, uniqueChattersSeen: 2,
    peakMessagesPerMinute: 3, scTotalsByCurrency: {}, eventsPersisted: 0, paidEventCount: 0 },
  rosterAppearances: [], notableEvents: [],
};
let root: Root;
let host: HTMLDivElement;
let fetcher: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  window.localStorage.clear(); invalidatePublicReads();
  db.execute.mockReset(); db.highlights.mockResolvedValue(data);
  fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  invalidatePublicReads(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});

describe.each(['0', '1'])('actual monitor result through server seed and client polling, cache=%s', (cache) => {
  it('recovers a partial viewer read immediately instead of waiting for the live heartbeat', async () => {
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', cache);
    db.execute.mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('relation "stream_viewer_snapshot" does not exist'));
    const partial = await getStreamMonitorSeries('fixture', start, null);
    expect(partial).not.toBeNull(); expect(partial!.viewerSamples).toEqual([]);

    // The table recovers before hydration. Exercise the real query/cache path
    // again to prove the incomplete result was not retained, then serve that
    // recovered result through the normal client endpoint boundary.
    db.execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { sampled_at: start, viewers: 100, segment: 0, fragmented: false },
    ]);
    const recovered = await getStreamMonitorSeries('fixture', start, null);
    expect(recovered!.viewerSamples).toHaveLength(1);
    expect(db.execute).toHaveBeenCalledTimes(4);
    fetcher.mockResolvedValue({ ok: true, json: async () => ({ data, monitor: recovered,
      status: 'live', actualStartAt: start.toISOString(), actualEndAt: null }) });

    const element = await ChatHighlights({ streamId: 'fixture', platform: 'youtube',
      platformVideoId: 'fixture', locale: 'en', streamStatus: 'live',
      actualStartAt: start, actualEndAt: null, monitor: partial });
    expect(element?.props.seedFetchedAtMs).toBeUndefined();
    await act(async () => root.render(element));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![0]).toBe('/api/stream/youtube/fixture/highlights');
    // Ending before the first heartbeat cannot cancel a request that was
    // incorrectly deferred: recovery has already happened at mount.
    await act(async () => window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT,
      { detail: { platform: 'youtube', videoId: 'fixture', status: 'ended' } })));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('still skips the initial request for a successful empty viewer result', async () => {
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', cache);
    db.execute.mockResolvedValue([]);
    const empty = await getStreamMonitorSeries('empty', start, null);
    expect(empty!.viewerSamples).toEqual([]); expect(empty!.fetchedAtMs).toBe(now);
    const element = await ChatHighlights({ streamId: 'empty', platform: 'youtube',
      platformVideoId: 'empty', locale: 'en', streamStatus: 'live',
      actualStartAt: start, actualEndAt: null, monitor: empty });
    expect(element?.props.seedFetchedAtMs).toBe(now);
    await act(async () => root.render(element));
    expect(fetcher).not.toHaveBeenCalled();
  });
});
