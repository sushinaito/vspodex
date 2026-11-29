import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ setSnap: vi.fn(), cleanups: [] as Array<() => void> }));
vi.mock('react', () => ({
  useState: (initial: unknown) => [initial, initial === null ? vi.fn() : state.setSnap],
  useRef: (current: unknown) => ({ current }),
  useEffect: (setup: () => (() => void) | void) => { const cleanup = setup(); if (cleanup) state.cleanups.push(cleanup); },
}));
vi.mock('./local-time', () => ({ LocalTime: () => null }));
vi.mock('./i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
import { StreamLiveState, STREAM_STATUS_EVENT } from './stream-live-state';

const initial = { status: 'live' as const, concurrentViewers: 10, actualStartAt: null, actualEndAt: null, scheduledStartAt: null };
let page: EventTarget & { visibilityState: DocumentVisibilityState };
let browser: EventTarget;
const fetcher = vi.fn();
const visibility = (value: DocumentVisibilityState) => {
  page.visibilityState = value;
  page.dispatchEvent(new Event('visibilitychange'));
};
beforeEach(() => {
  vi.useFakeTimers();
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  browser = new EventTarget();
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', browser);
  vi.stubGlobal('fetch', fetcher);
  fetcher.mockReset();
  state.setSnap.mockClear();
});
afterEach(() => {
  state.cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['fetch', 'body'])('recovers from a hung %s on the next normal tick and ignores the late result', async (phase) => {
  let resume!: (data: unknown) => void;
  const stalled = new Promise((resolve) => { resume = resolve; });
  fetcher.mockImplementationOnce(() => phase === 'fetch' ? stalled : Promise.resolve({ ok: true, json: () => stalled }));
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ ...initial, status: 'ended', actualEndAt: '2026-09-15T12:00:00Z' }) });
  const status = vi.fn();
  browser.addEventListener(STREAM_STATUS_EVENT, status);
  StreamLiveState({ platform: 'youtube', videoId: 'fixture', initial });
  await vi.advanceTimersByTimeAsync(0);
  const transport = fetcher.mock.calls[0]![1].signal as AbortSignal;
  visibility('hidden'); visibility('visible');
  await vi.advanceTimersByTimeAsync(9000);
  expect(transport.aborted).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(state.setSnap).not.toHaveBeenCalled(); // retain last good/SSR state
  resume(phase === 'fetch' ? { ok: true, json: async () => ({ ...initial, concurrentViewers: 999 }) } : { ...initial, concurrentViewers: 999 });
  await vi.advanceTimersByTimeAsync(14999);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(state.setSnap).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(state.setSnap).toHaveBeenCalledOnce();
  expect(state.setSnap).toHaveBeenCalledWith(expect.objectContaining({ status: 'ended' }));
  expect(status).toHaveBeenCalledOnce();
});

it('keeps a timed-out poll idle while hidden and aborts transport on teardown', async () => {
  fetcher.mockImplementation(() => new Promise(() => {}));
  StreamLiveState({ platform: 'youtube', videoId: 'fixture', initial });
  await vi.advanceTimersByTimeAsync(0);
  visibility('hidden');
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  visibility('visible');
  await vi.advanceTimersByTimeAsync(0);
  expect(fetcher).toHaveBeenCalledTimes(2);
  const transport = fetcher.mock.calls[1]![1].signal as AbortSignal;
  state.cleanups.splice(0).forEach((cleanup) => cleanup());
  expect(transport.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(60000);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  expect(state.setSnap).not.toHaveBeenCalled();
});
