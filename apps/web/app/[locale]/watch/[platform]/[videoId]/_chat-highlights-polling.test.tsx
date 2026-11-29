// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHighlightsPanel } from './_chat-highlights-panel';
import { STREAM_STATUS_EVENT } from '@/components/stream-live-state';

type Props = Parameters<typeof ChatHighlightsPanel>[0];
const now = new Date('2026-09-13T00:00:00Z').getTime();
const data: NonNullable<Props['data']> = {
  state: { status: 'active', mode: 'live', totalMessagesSeen: 10, uniqueChattersSeen: 2,
    peakMessagesPerMinute: 3, scTotalsByCurrency: {}, eventsPersisted: 0, paidEventCount: 0 },
  rosterAppearances: [], notableEvents: [],
};
const monitor: NonNullable<Props['monitor']> = {
  durationSeconds: 3600, bucketSeconds: 60, buckets: [{ offsetSeconds: 0, scCount: 0, viewers: null }],
  viewerSamples: [{ offsetSeconds: 0, viewers: 100 }], hasViewerSeries: true,
};
let root: Root;
let host: HTMLDivElement;
let fetcher: ReturnType<typeof vi.fn>;
let props: Props;

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  window.localStorage.clear();
  fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data, monitor,
    status: 'live', actualStartAt: '2026-09-12T23:00:00Z', actualEndAt: null }) });
  vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  props = { data, monitor, platform: 'youtube', platformVideoId: 'fixture', locale: 'en',
    streamStatus: 'live', actualStartAtIso: '2026-09-12T23:00:00Z', actualEndAtIso: null, seedFetchedAtMs: now };
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.useRealTimers(); vi.unstubAllGlobals();
});
async function render(overrides: Partial<Props> = {}) {
  props = { ...props, ...overrides };
  await act(async () => root.render(<ChatHighlightsPanel {...props} />));
}
async function advance(ms: number) { await act(async () => vi.advanceTimersByTimeAsync(ms)); }
async function visibility(state: DocumentVisibilityState) {
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
async function status(value: Props['streamStatus']) {
  await act(async () => window.dispatchEvent(new CustomEvent(STREAM_STATUS_EVENT,
    { detail: { platform: props.platform, videoId: props.platformVideoId, status: value } })));
}

describe('fresh SSR seed polling', () => {
  it('skips only the initial poll and keeps the regular heartbeat', async () => {
    await render(); expect(fetcher).not.toHaveBeenCalled();
    await advance(30_000); expect(fetcher).toHaveBeenCalledTimes(1);
    await advance(30_000); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([undefined, now - 15_000, now - 60_000, now + 1, NaN])(
    'fetches immediately for missing/stale/invalid freshness %s', async (seedFetchedAtMs) => {
      await render({ seedFetchedAtMs }); expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it.each([{ data: null }, { monitor: null },
    { data: { ...data, state: { ...data.state, paidEventCount: 1 } },
      monitor: { ...monitor, buckets: [{ offsetSeconds: 0, scCount: 1, viewers: null }] } },
  ])('recovers missing or incomplete seeds immediately', async (overrides) => {
    await render(overrides); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('fetches immediately when a scheduled stream goes live', async () => {
    await render({ streamStatus: 'scheduled' }); expect(fetcher).not.toHaveBeenCalled();
    await status('live'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('fetches immediately on expansion and visible catch-up', async () => {
    await render();
    const toggle = host.querySelector<HTMLButtonElement>('.ts-chat-hl__header')!;
    await act(async () => toggle.click()); await advance(60_000); expect(fetcher).not.toHaveBeenCalled();
    await act(async () => toggle.click()); expect(fetcher).toHaveBeenCalledTimes(1);
    await visibility('hidden'); await advance(30_000); expect(fetcher).toHaveBeenCalledTimes(1);
    await visibility('visible'); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not spend a hidden mount allowance on focus', async () => {
    await visibility('hidden'); await render(); expect(fetcher).not.toHaveBeenCalled();
    await visibility('visible'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([10_000, 20_000])('refreshes a persisted collapsed mount when expanded after %ims', async (delay) => {
    window.localStorage.setItem('ts-chat-hl-collapsed', '1');
    await render(); await advance(delay); expect(fetcher).not.toHaveBeenCalled();
    const toggle = host.querySelector<HTMLButtonElement>('.ts-chat-hl__header')!;
    await act(async () => toggle.click()); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('retains the last good panel after failure and stops when ended', async () => {
    await render(); fetcher.mockResolvedValue({ ok: false });
    await advance(30_000); expect(host.textContent).toContain('Stream monitor');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await status('ended'); await advance(60_000); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('resets the allowance only when stream identity changes', async () => {
    await render(); await advance(30_000); expect(fetcher).toHaveBeenCalledTimes(1);
    await advance(25_000);
    await render({ data: { ...data }, seedFetchedAtMs: Date.now() - 5_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    // At the next tick the new seed is only 10s old. Re-arming the allowance
    // on payload identity would wrongly skip this tick and fail the assertion.
    await advance(5_000); expect(fetcher).toHaveBeenCalledTimes(2);
    await render({ platformVideoId: 'second', seedFetchedAtMs: Date.now() });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await advance(30_000); expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.at(-1)![0]).toContain('/second/highlights');
  });
});
