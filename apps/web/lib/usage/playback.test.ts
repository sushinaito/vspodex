// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installUsageLocks } from './test-support';
let client: typeof import('./client');
let playback: typeof import('./playback');
let stop: (() => void) | undefined;
let unregister: (() => void) | undefined;
const fetcher = vi.fn();
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-24T01:00:00Z'));
  localStorage.clear();
  installUsageLocks();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  Object.defineProperty(navigator, 'doNotTrack', {
    configurable: true,
    value: '0',
  });
  Object.defineProperty(navigator, 'globalPrivacyControl', {
    configurable: true,
    value: false,
  });
  fetcher.mockReset().mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', fetcher);
  client = await import('./client');
  playback = await import('./playback');
});
afterEach(() => {
  unregister?.();
  stop?.();
  unregister = stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('a mounted paused player cannot make the next account active', async () => {
  stop = client.startUsageCollection('a');
  await vi.advanceTimersByTimeAsync(0);
  let playing = true;
  const start = Date.now();
  unregister = playback.registerUsagePlayer(() => ({
    position: (Date.now() - start) / 1000,
    playing,
  }));
  await vi.advanceTimersByTimeAsync(80_000);
  expect(JSON.parse(fetcher.mock.calls[0]![1].body).flags.engaged).toBe(true);
  playing = false;
  stop();
  stop = client.startUsageCollection('b');
  await vi.advanceTimersByTimeAsync(80_000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags.engaged).toBe(false);
});
it('disabled playback cannot be reported when collection is enabled with the player paused', async () => {
  localStorage.setItem(client.USAGE_OPTOUT_KEY, '1');
  stop = client.startUsageCollection(null);
  let playing = true;
  const start = Date.now();
  unregister = playback.registerUsagePlayer(() => ({
    position: (Date.now() - start) / 1000,
    playing,
  }));
  await vi.advanceTimersByTimeAsync(80_000);
  playing = false;
  localStorage.removeItem(client.USAGE_OPTOUT_KEY);
  window.dispatchEvent(new Event(client.USAGE_PREFERENCE_EVENT));
  await vi.advanceTimersByTimeAsync(80_000);
  expect(fetcher).not.toHaveBeenCalled();
});
it('requires a fresh threshold after every identity or consent generation', () => {
  const measure = new playback.PlaybackMeasure();
  const a = {},
    b = {};
  const start = Date.now();
  for (let i = 0; i <= 59; i++) measure.sample(i, true, start + i * 1000, a);
  expect(measure.seconds).toBe(59);
  measure.sample(60, true, start + 60_000, b);
  expect(measure.seconds).toBe(0);
  measure.sample(61, true, start + 61_000, b);
  expect(measure.seconds).toBe(1);
  for (let i = 62; i < 130; i++) measure.sample(i, true, start + i * 1000, null);
  expect(measure.seconds).toBe(0);
  measure.sample(130, false, start + 130_000, b);
  expect(measure.seconds).toBe(0);
});
it('does not carry concurrent multiview seconds into another account', async () => {
  stop = client.startUsageCollection('a');
  await vi.advanceTimersByTimeAsync(0);
  const start = Date.now();
  const read = () => ({ position: (Date.now() - start) / 1000, playing: true });
  const one = playback.registerUsagePlayer(read),
    two = playback.registerUsagePlayer(read);
  unregister = () => {
    one();
    two();
  };
  await vi.advanceTimersByTimeAsync(15_000); // Two samples of concurrent advancement = 10 seconds.
  stop();
  stop = client.startUsageCollection('b');
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags.succeeded).toBe(0);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(JSON.parse(localStorage.getItem(client.USAGE_STORAGE_KEY)!).flags.succeeded).toBe(8);
});
