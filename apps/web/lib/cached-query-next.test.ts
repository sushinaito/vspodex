// Use the pinned Next implementation, not a mock of unstable_cache. Only the
// cache backing store and database callback are in-memory; no hosted work runs.
import 'next/dist/server/node-environment-baseline';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every promise the code hands to the platform's waitUntil. A Worker request
// ends once these settle; anything not among them may never finish.
const retained = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('@vercel/functions', () => ({ waitUntil: (promise: Promise<unknown>) => { retained.push(promise); } }));

import { cachedQuery, cachedQueryWithFill } from './cached-query';

interface CacheValue {
  kind: string;
  data: { body: string };
  revalidate: number;
}
const entries = new Map<string, { value: CacheValue; isStale: boolean }>();
const backing = {
  isOnDemandRevalidate: false,
  generateSimpleCacheKey: async (key: string) => createHash('sha256').update(key).digest('hex'),
  get: vi.fn(async (key: string) => entries.get(key) ?? null),
  set: vi.fn(async (key: string, value: CacheValue, _options: unknown) => {
    entries.set(key, { value, isStale: false });
  }),
};

beforeEach(() => {
  entries.clear();
  retained.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal('__incrementalCache', backing);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('cachedQuery with actual Next Data Cache', () => {
  it('reuses the backing entry across separately constructed invocation wrappers', async () => {
    const read = vi.fn(async (id: string) => ({ id }));
    const query = cachedQuery(read, ['next-key'], { revalidate: 30, tags: ['streams'] });
    expect(await query('a')).toEqual({ id: 'a' });
    expect(await query('a')).toEqual({ id: 'a' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(backing.set).toHaveBeenCalledTimes(1);
    expect(backing.set).toHaveBeenLastCalledWith(
      expect.any(String), expect.objectContaining({ revalidate: 30 }),
      expect.objectContaining({ tags: ['streams'] }),
    );
  });

  it('keeps arguments and original callback identities in the cache key', async () => {
    const first = cachedQuery(async (id: string) => `first:${id}`, ['identity'], {});
    const second = cachedQuery(async (id: string) => `second:${id}`, ['identity'], {});
    expect(await first('a')).toBe('first:a');
    expect(await first('b')).toBe('first:b');
    expect(await second('a')).toBe('second:a');
    expect(entries.size).toBe(3);
  });

  it('does not duplicate slow SQL and later serves its persisted result', async () => {
    const read = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6000));
      return { result: 'slow' };
    });
    const query = cachedQuery(read, ['slow-next'], { revalidate: 30 });
    const pending = query();
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toEqual({ result: 'slow' });
    expect(await query()).toEqual({ result: 'slow' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('escapes a stuck cache lookup without a second callback when lookup recovers late', async () => {
    let release!: (value: null) => void;
    backing.get.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const read = vi.fn(async () => 'direct');
    const pending = cachedQuery(read, ['lookup-next'], {})();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe('direct');
    release(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed attempt or poison a later independent call', async () => {
    const error = Object.assign(new Error('handshake exhausted'), { code: 'CONNECT_TIMEOUT' });
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('recovered');
    const query = cachedQuery(read, ['recover-next'], {});
    await expect(query()).rejects.toBe(error);
    expect(entries.size).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await query()).toBe('recovered');
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('cachedQueryWithFill with actual Next Data Cache', () => {
  it('answers a stale entry in a request, shares the cache\'s own refresh, and stores it', async () => {
    const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
    // A minimal request work store: the in-request (route/page) path, where
    // Next answers a stale entry at once and refreshes it in the background.
    // Each request has its own store; its pending revalidations are what the
    // platform keeps alive after the response.
    let store = { pendingRevalidates: {} as Record<string, Promise<unknown>> };
    const inRequest = async <T,>(fn: () => Promise<T>) => {
      store = { route: '/state', incrementalCache: backing, isStaticGeneration: false, isDraftMode: false, isOnDemandRevalidate: false, pendingRevalidates: {} } as never;
      return workAsyncStorage.run(store as never, fn);
    };
    let n = 0;
    const read = vi.fn(async () => ({ n: ++n }));
    const query = cachedQueryWithFill(read, ['stale-next'], { revalidate: 60 });
    expect((await inRequest(() => query())).value).toEqual({ n: 1 });
    await Promise.all(Object.values(store.pendingRevalidates));
    for (const entry of entries.values()) entry.isStale = true;
    const { value, fill } = await inRequest(() => query());
    expect(value).toEqual({ n: 1 });
    expect(await fill()).toEqual({ n: 2 });
    await Promise.all(Object.values(store.pendingRevalidates));
    expect(read).toHaveBeenCalledTimes(2);
    // The refresh this invocation shared is the one the cache stored.
    expect((await inRequest(() => query())).value).toEqual({ n: 2 });
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('cachedQuery keeps a stale refresh alive until the cache stores it', () => {
  // Next hands its pending revalidations to waitUntil once, when the shell
  // starts streaming (and never on an RSC request). Under [locale]/loading.tsx
  // a page's query starts after that, so its background refresh belongs to no
  // waitUntil of Next's. On Workers only what cachedQuery retains survives the
  // response: retaining just the read let the write after it be dropped, and
  // the production /clips feed served one stale entry for 18 hours.
  it('retains the cache write that follows the background read', async () => {
    const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
    const request = <T,>(fn: () => Promise<T>) => workAsyncStorage.run({
      route: '/clips', incrementalCache: backing, isStaticGeneration: false, isDraftMode: false,
      isOnDemandRevalidate: false, pendingRevalidates: {},
    } as never, fn);
    // A KV put takes real time after the read has returned.
    backing.set.mockImplementation(async (key: string, value: CacheValue) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      entries.set(key, { value, isStale: false });
    });
    let n = 0;
    const query = cachedQuery(async () => ({ n: ++n }), ['clips-feed-swr'], { revalidate: 300, tags: ['clips'] });
    expect(await request(() => query())).toEqual({ n: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    for (const entry of entries.values()) entry.isStale = true;

    retained.length = 0;
    expect(await request(() => query())).toEqual({ n: 1 });
    // The request ends when everything handed to waitUntil has settled; read
    // what the cache holds at that moment.
    let storedAtEnd: unknown;
    const end = Promise.all(retained).then(() => {
      storedAtEnd = [...entries.values()].map((entry) => JSON.parse(entry.value.data.body));
    });
    await vi.advanceTimersByTimeAsync(1000);
    await end;
    expect(n).toBe(2);
    expect(storedAtEnd).toEqual([{ n: 2 }]);
  });

  it('stops holding the request open after the fill budget when a write never settles', async () => {
    const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
    const store = { route: '/clips', incrementalCache: backing, isStaticGeneration: false, isDraftMode: false,
      isOnDemandRevalidate: false, pendingRevalidates: {} };
    backing.set.mockImplementation(() => new Promise(() => {}));
    await workAsyncStorage.run(store as never, () => cachedQuery(async () => 'x', ['clips-feed-hung'], {})());
    let released = false;
    void Promise.all(retained).then(() => { released = true; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(released).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(released).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains nothing extra on a fresh hit', async () => {
    const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
    const request = <T,>(fn: () => Promise<T>) => workAsyncStorage.run({
      route: '/clips', incrementalCache: backing, isStaticGeneration: false, isDraftMode: false,
      isOnDemandRevalidate: false, pendingRevalidates: {},
    } as never, fn);
    const read = vi.fn(async () => 'fresh');
    const query = cachedQuery(read, ['clips-feed-hit'], { revalidate: 300 });
    await request(() => query());
    await vi.advanceTimersByTimeAsync(0);
    retained.length = 0;
    expect(await request(() => query())).toBe('fresh');
    expect(read).toHaveBeenCalledTimes(1);
    await Promise.all(retained);
    expect(backing.set).toHaveBeenCalledTimes(1);
  });
});

describe('cachedQueryWithFill: the attempt contract in a request', () => {
  const request = async () => {
    const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
    const store = { route: '/state', incrementalCache: backing, isStaticGeneration: false, isDraftMode: false, isOnDemandRevalidate: false, pendingRevalidates: {} as Record<string, Promise<unknown>> };
    return { store, run: <T,>(fn: () => Promise<T>) => workAsyncStorage.run(store as never, fn) };
  };

  it('answers the stale value while its refresh is still pending', async () => {
    let finish!: (v: { n: number }) => void;
    let n = 0;
    const read = vi.fn(() => (++n === 1 ? Promise.resolve({ n: 1 }) : new Promise<{ n: number }>((resolve) => { finish = resolve; })));
    const query = cachedQueryWithFill(read, ['pending-next'], { revalidate: 60 });
    const first = await request();
    await first.run(() => query());
    await Promise.all(Object.values(first.store.pendingRevalidates));
    for (const entry of entries.values()) entry.isStale = true;
    const second = await request();
    const { value, fill } = await second.run(() => query());
    expect(value).toEqual({ n: 1 });
    expect(read).toHaveBeenCalledTimes(2);
    finish({ n: 2 });
    expect(await fill()).toEqual({ n: 2 });
  });

  it('does not share attempts between two same-key invocations in one request', async () => {
    let n = 0;
    let finishA!: (v: { n: number }) => void;
    const read = vi.fn(() => {
      n += 1;
      if (n === 2) return new Promise<{ n: number }>((resolve) => { finishA = resolve; });
      return Promise.resolve({ n });
    });
    const query = cachedQueryWithFill(read, ['same-request'], { revalidate: 60 });
    const first = await request();
    await first.run(() => query());
    await Promise.all(Object.values(first.store.pendingRevalidates));
    for (const entry of entries.values()) entry.isStale = true;
    const second = await request();
    // A starts the cache's refresh, which stays pending; B, in the same
    // request, finds it pending and starts no callback of its own.
    const a = await second.run(() => query());
    const b = await second.run(() => query());
    expect(a.value).toEqual({ n: 1 });
    expect(b.value).toEqual({ n: 1 });
    expect(read).toHaveBeenCalledTimes(2);
    // B's fill is its own direct attempt, which the cache does not store.
    expect(await b.fill()).toEqual({ n: 3 });
    expect(read).toHaveBeenCalledTimes(3);
    finishA({ n: 2 });
    expect(await a.fill()).toEqual({ n: 2 });
    await Promise.all(Object.values(second.store.pendingRevalidates));
    const third = await request();
    expect((await third.run(() => query())).value).toEqual({ n: 2 });
  });
});
