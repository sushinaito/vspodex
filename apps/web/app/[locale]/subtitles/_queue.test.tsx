// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/local-time', () => ({ LocalTime: () => null }));
vi.mock('@/components/console/use-display-clock', () => ({ useDisplayClock: () => Date.parse('2026-09-14T00:00:00Z') }));
import { SubtitleQueue } from './_queue';
const snapshot = { items: [], total: 0, asOf: '2026-09-14T00:00:00Z' };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(snapshot.asOf));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => snapshot });
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('subtitle queue polling budget', () => {
  it('restarts an aborted mount without a five-minute failure cooldown', async () => {
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    await act(() => root.render(<StrictMode><SubtitleQueue /></StrictMode>));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('subtitles.queueEmpty');
    expect(host.textContent).not.toContain('subtitles.queueUnavailable');
  });
  it('loads on mount and backs off empty queues and failures for five minutes', async () => {
    await act(() => root.render(<SubtitleQueue />));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(299999); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('subtitles.refreshFailed');
    await act(async () => { await vi.advanceTimersByTimeAsync(299999); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(host.textContent).not.toContain('subtitles.refreshFailed');
  });
  it('renders progress changes every minute and removes completed jobs', async () => {
    const item = { platform: 'youtube', videoId: 'job-1', title: 'Working stream', thumbnailUrl: null,
      slug: 'member', channelName: 'Member', accent: null, stage: 'translating', pct: 15, updatedAt: snapshot.asOf };
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, items: [item], total: 1 }) });
    await act(() => root.render(<SubtitleQueue />));
    expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('15');
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, asOf: new Date(Date.now()).toISOString(),
      items: [{ ...item, pct: 50 }], total: 1 }) });
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50');
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
    expect(host.textContent).toContain('subtitles.queueEmpty');
    await act(async () => { await vi.advanceTimersByTimeAsync(299999); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('labels solo streams that wait for capacity and polls them at the idle cadence', async () => {
    const waiting = { platform: 'youtube', videoId: 'job-2', title: 'Solo stream', thumbnailUrl: null,
      slug: 'member', channelName: 'Member', accent: null, stage: 'waiting', pct: null, updatedAt: snapshot.asOf };
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ...snapshot, items: [waiting, { ...waiting, videoId: 'job-3' }], total: 2 }) });
    await act(() => root.render(<SubtitleQueue />));
    expect(host.querySelectorAll('.ts-translation-job.is-queued')).toHaveLength(2);
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
    expect(host.textContent).toContain('subtitles.waitingCapacity');
    expect(host.textContent).not.toContain('subtitles.queued');
    await act(async () => { await vi.advanceTimersByTimeAsync(299999); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('keeps the capacity label on a waiting row older than 45 minutes', async () => {
    // Ticks stop restamping while a long backfill holds the runner; a waiting
    // stream never started, so it is not "waiting to resume". A stale queued
    // row still is.
    const old = new Date(Date.parse(snapshot.asOf) - 46 * 60_000).toISOString();
    const waiting = { platform: 'youtube', videoId: 'job-4', title: 'Solo stream', thumbnailUrl: null,
      slug: 'member', channelName: 'Member', accent: null, stage: 'waiting', pct: null, updatedAt: old };
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ...snapshot, items: [waiting, { ...waiting, videoId: 'job-5', stage: 'queued' }], total: 2 }) });
    await act(() => root.render(<SubtitleQueue />));
    const labels = [...host.querySelectorAll('.ts-translation-job__steps b')].map((b) => b.textContent);
    expect(labels).toEqual(['subtitles.waitingCapacity', 'subtitles.resume']);
  });
  it('shows loading without an error until the initial request fails', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('timeout')));
    }));
    await act(() => root.render(<SubtitleQueue />));
    expect(host.textContent).toContain('subtitles.queueLoading');
    expect(host.textContent).not.toContain('subtitles.queueUnavailable');
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(host.textContent).toContain('subtitles.queueUnavailable');
    expect(host.textContent).not.toContain('subtitles.queueLoading');
    fetchMock.mockResolvedValue({ ok: true, json: async () => snapshot });
    await act(() => host.querySelector<HTMLButtonElement>('.ts-translation-lane__note button')!.click());
    expect(host.textContent).toContain('subtitles.queueEmpty');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('skips hidden ticks, prevents overlapping retries and aborts on unmount', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    await act(() => root.render(<SubtitleQueue />));
    await act(async () => { await vi.advanceTimersByTimeAsync(600000); });
    expect(fetchMock).not.toHaveBeenCalled();
    await act(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(() => root.render(null));
    expect(signal?.aborted).toBe(true);
  });
  it('renders a compact inline status instead of the tall empty box when zero jobs are active or queued', async () => {
    await act(() => root.render(<SubtitleQueue />));
    expect(host.querySelector('.ts-translation-lane--compact')).not.toBeNull();
    expect(host.querySelector('.ts-translation-lane__empty')).toBeNull();
    expect(host.textContent).toContain('subtitles.queueEmpty');
  });
});
