import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicReadCache, invalidatePublicReads, readPublicData } from './public-read-cache';

afterEach(() => { invalidatePublicReads(); vi.unstubAllEnvs(); });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('completed public-read cache', () => {
  it('preserves dates and read timestamps, isolating callers and the loader', async () => {
    let now = 0;
    const cache = createPublicReadCache(() => now);
    const payload = { fetchedAtMs: 123, date: new Date('2026-09-01'), nested: ['first'] };
    const load = vi.fn(async () => payload);
    const first = await cache.read('highlights', ['a'], load);
    first.nested.push('mutation'); now = 14_999;
    const second = await cache.read('highlights', ['a'], load);
    expect(second).toEqual({ fetchedAtMs: 123, date: payload.date, nested: ['first'] });
    expect(second.date).toBeInstanceOf(Date);
    second.date.setFullYear(2000);
    expect((await cache.read('highlights', ['a'], load)).date.getFullYear()).toBe(2026);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('expires exactly 15s from read start, including time spent loading', async () => {
    let now = 0;
    const cache = createPublicReadCache(() => now);
    const load = vi.fn(async () => { now += 4_000; return { ok: true }; });
    await cache.read('monitor', ['a'], load);
    now = 14_999; await cache.read('monitor', ['a'], load);
    expect(load).toHaveBeenCalledTimes(1);
    now = 15_000; await cache.read('monitor', ['a'], load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not retain a read that finishes after its entire TTL', async () => {
    let now = 0;
    const cache = createPublicReadCache(() => now);
    const load = vi.fn(async () => { now += 15_000; return []; });
    await cache.read('collaborators', ['a'], load);
    await cache.read('collaborators', ['a'], load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.stats().entries).toBe(0);
  });

  it('separates families, types, tuple boundaries and monitor date windows', async () => {
    const cache = createPublicReadCache();
    const load = vi.fn(async () => load.mock.calls.length);
    for (const parts of [['1'], [1], [null], ['a/b', 'c'], ['a', 'b/c'], ['a', 1, null], ['a', 1, 2]]) {
      await cache.read('monitor', parts, load);
      await cache.read('monitor', parts, load);
    }
    await cache.read('highlights', ['1'], load);
    expect(load).toHaveBeenCalledTimes(8);
  });

  it('does not retain null, undefined, thrown errors or marked partial success', async () => {
    const cache = createPublicReadCache();
    const error = new Error('database unavailable');
    const load = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(error).mockImplementationOnce(async (partial) => { partial(); return { data: [] }; })
      .mockResolvedValue({ data: [1] });
    expect(await cache.read('highlights', ['a'], load)).toBeNull();
    expect(await cache.read('highlights', ['a'], load)).toBeUndefined();
    await expect(cache.read('highlights', ['a'], load)).rejects.toBe(error);
    expect(await cache.read('highlights', ['a'], load)).toEqual({ data: [] });
    expect(await cache.read('highlights', ['a'], load)).toEqual({ data: [1] });
    await cache.read('highlights', ['a'], load);
    expect(load).toHaveBeenCalledTimes(5);
  });

  it('does not couple a later caller to a stalled read or let older completion replace newer data', async () => {
    const cache = createPublicReadCache(() => 0);
    const stalled = deferred<string[]>();
    const first = cache.read('collaborators', ['a'], () => stalled.promise);
    expect(await cache.read('collaborators', ['a'], async () => ['new'])).toEqual(['new']);
    stalled.resolve(['old']); await first;
    expect(await cache.read('collaborators', ['a'], async () => ['unexpected'])).toEqual(['new']);
  });

  it('propagates a delayed rejection only to its original request', async () => {
    const cache = createPublicReadCache();
    const stalled = deferred<unknown>();
    const first = cache.read('collaborators', ['a'], () => stalled.promise);
    const assertion = expect(first).rejects.toThrow('late failure');
    expect(await cache.read('collaborators', ['a'], async () => ['recovered'])).toEqual(['recovered']);
    stalled.reject(new Error('late failure')); await assertion;
    expect(await cache.read('collaborators', ['a'], async () => [])).toEqual(['recovered']);
  });

  it('does not repopulate a family after invalidation during a fill', async () => {
    const cache = createPublicReadCache();
    const pending = deferred<string[]>();
    const first = cache.read('collaborators', ['a'], () => pending.promise);
    await cache.read('monitor', ['a'], async () => [1]);
    cache.invalidate(['collaborators']);
    pending.resolve(['pre-moderation']); await first;
    expect(cache.stats().entries).toBe(1);
    expect(await cache.read('collaborators', ['a'], async () => ['post-moderation'])).toEqual(['post-moderation']);
    expect(await cache.read('monitor', ['a'], async () => [2])).toEqual([1]);
  });

  it('bounds staleness in another runtime even when invalidation cannot reach it', async () => {
    let now = 0;
    const first = createPublicReadCache(() => now), other = createPublicReadCache(() => now);
    let visible = ['public'];
    const load = async () => visible;
    await first.read('collaborators', ['a'], load); await other.read('collaborators', ['a'], load);
    visible = []; first.invalidate();
    expect(await first.read('collaborators', ['a'], load)).toEqual([]);
    now = 14_999; expect(await other.read('collaborators', ['a'], load)).toEqual(['public']);
    now = 15_000; expect(await other.read('collaborators', ['a'], load)).toEqual([]);
  });

  it('bounds entry count and evicts completed entries without affecting queries', async () => {
    const cache = createPublicReadCache();
    for (let i = 0; i < 65; i++) await cache.read('monitor', [i], async () => [i]);
    expect(cache.stats().entries).toBe(64);
    expect(await cache.read('monitor', [0], async () => ['new'])).toEqual(['new']);
  });

  it('bounds serialized bytes and rejects oversized or unsupported payloads', async () => {
    const cache = createPublicReadCache();
    for (let i = 0; i < 40; i++) await cache.read('monitor', [i], async () => 'x'.repeat(100_000));
    expect(cache.stats().bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(cache.stats().entries).toBe(20);
    const tooBig = vi.fn(async () => 'x'.repeat(128 * 1024));
    await cache.read('monitor', ['large'], tooBig); await cache.read('monitor', ['large'], tooBig);
    expect(tooBig).toHaveBeenCalledTimes(2);
    const unsupported = { method: () => 'ok' };
    expect(await cache.read('monitor', ['unsupported'], async () => unsupported)).toBe(unsupported);
  });

  it('sweeps expired entries on insert and rejects invalid keys without growing storage', async () => {
    let now = 0;
    const cache = createPublicReadCache(() => now);
    await cache.read('monitor', ['old'], async () => [1]); now = 15_000;
    await cache.read('monitor', ['new'], async () => [2]);
    expect(cache.stats().entries).toBe(1);
    for (const key of [[NaN], [Infinity], ['x'.repeat(129)], [1, 2, 3, 4, 5]]) {
      await cache.read('monitor', key, async () => [3]);
    }
    expect(cache.stats().entries).toBe(1);
  });

  it('discards an entry if an injected clock moves backwards', async () => {
    let now = 100;
    const cache = createPublicReadCache(() => now);
    await cache.read('monitor', ['a'], async () => [1]); now = 0;
    expect(await cache.read('monitor', ['a'], async () => [2])).toEqual([2]);
  });

  it.each([undefined, '0', 'true'])('keeps original query counts with cache flag %s', async (flag) => {
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', flag);
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    const load = vi.fn(async () => []);
    await readPublicData('monitor', ['a'], load); await readPublicData('monitor', ['a'], load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('requires the bounded chart flag and only clears appropriate tag families', async () => {
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1'); vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '0');
    const load = vi.fn(async () => []);
    await readPublicData('monitor', ['a'], load); await readPublicData('monitor', ['a'], load);
    expect(load).toHaveBeenCalledTimes(2);
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    await readPublicData('monitor', ['a'], load); await readPublicData('collaborators', ['a'], load);
    invalidatePublicReads('clips'); invalidatePublicReads('collab-lookup');
    await readPublicData('monitor', ['a'], load); await readPublicData('collaborators', ['a'], load);
    expect(load).toHaveBeenCalledTimes(5);
    invalidatePublicReads('streams'); await readPublicData('monitor', ['a'], load);
    expect(load).toHaveBeenCalledTimes(6);
  });

  it('supports live-slots and channels-index families without evicting them on collab-lookup invalidation', async () => {
    vi.stubEnv('WEB_PUBLIC_READ_CACHE_ENABLED', '1');
    vi.stubEnv('WEB_QUOTA_SAVINGS_ENABLED', '1');
    const liveLoad = vi.fn(async () => [{ id: '1' }]);
    const channelsLoad = vi.fn(async () => [{ slug: 'a' }]);
    await readPublicData('live-slots', ['all'], liveLoad);
    await readPublicData('channels-index', ['all'], channelsLoad);
    invalidatePublicReads('collab-lookup');
    await readPublicData('live-slots', ['all'], liveLoad);
    await readPublicData('channels-index', ['all'], channelsLoad);
    expect(liveLoad).toHaveBeenCalledTimes(1);
    expect(channelsLoad).toHaveBeenCalledTimes(1);
    invalidatePublicReads('streams');
    await readPublicData('live-slots', ['all'], liveLoad);
    expect(liveLoad).toHaveBeenCalledTimes(2);
    invalidatePublicReads('list-all-channels');
    await readPublicData('channels-index', ['all'], channelsLoad);
    expect(channelsLoad).toHaveBeenCalledTimes(2);
  });
});
