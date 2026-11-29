// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StreamLiveState } from './stream-live-state';

vi.mock('./local-time', () => ({ LocalTime: () => null }));
vi.mock('./i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
const ended = { status: 'ended' as const, concurrentViewers: null, actualStartAt: null, actualEndAt: null, scheduledStartAt: null };
let root: Root;
const fetcher = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  fetcher.mockReset().mockResolvedValue({ ok: true, json: async () => ended });
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const render = async (videoId = 'fixture') => {
  await act(async () => root.render(<StreamLiveState platform="youtube" videoId={videoId} initial={ended} />));
};
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

it.each([true, false])('stops requests and timers after eight ended attempts, including failed requests (ok=%s)', async (ok) => {
  fetcher.mockResolvedValue({ ok, json: async () => ended });
  await render();
  for (let i = 0; i < 20; i++) await advance(15000);
  expect(fetcher).toHaveBeenCalledTimes(8);
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(fetcher).toHaveBeenCalledTimes(8);
  await render('second-video');
  expect(fetcher).toHaveBeenCalledTimes(9);
});

it('accepts a late live correction within the bounded window and retains live polling', async () => {
  fetcher.mockResolvedValueOnce({ ok: true, json: async () => ended });
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ ...ended, status: 'live' }) });
  await render();
  for (let i = 0; i < 20; i++) await advance(15000);
  expect(fetcher).toHaveBeenCalledTimes(21);
});

it('does not restart an expired ended window after returning from a hidden tab', async () => {
  await render();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await advance(180000);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('resumes polling when a previously exhausted live SSR key is corrected back to live', async () => {
  const live = { ...ended, status: 'live' as const };
  await act(async () => root.render(<StreamLiveState platform="youtube" videoId="fixture" initial={live} />));
  for (let i = 0; i < 12; i++) await advance(15000);
  expect(vi.getTimerCount()).toBe(0);
  const exhaustedCount = fetcher.mock.calls.length;
  // An unrelated rerender must not reopen an exhausted generation.
  await act(async () => root.render(<StreamLiveState platform="youtube" videoId="fixture" initial={live} showViewers={false} />));
  await advance(15000);
  expect(fetcher).toHaveBeenCalledTimes(exhaustedCount);
  await render(); // same video, SSR now agrees that it ended
  const endedCount = fetcher.mock.calls.length;
  expect(endedCount).toBeGreaterThan(exhaustedCount);
  fetcher.mockResolvedValue({ ok: true, json: async () => live });
  await act(async () => root.render(<StreamLiveState platform="youtube" videoId="fixture" initial={live} />));
  for (let i = 0; i < 10; i++) await advance(15000);
  expect(fetcher.mock.calls.length).toBeGreaterThan(endedCount + 8);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
});
