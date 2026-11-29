import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({ factory: vi.fn(), keepAlive: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: cache.keepAlive }));
vi.mock('next/cache', () => ({ unstable_cache: cache.factory }));
import { cachedQuery, cachedQueryWithFill } from './cached-query';
import { currentQueryAbortSignal, withQueryDeadline } from '@tsukimi/db';
import { NATIVE_SIMILARITY_THRESHOLD, NATIVE_TEXT_PROFILE_ID } from '@tsukimi/db/d1/native-identity';
import { currentNativeWebContext, withNativeWebResponse, type NativeUsageSettled, type NativeWebBinding } from './db/native-web-context';

beforeEach(() => {
  vi.useFakeTimers();
  cache.factory.mockReset().mockImplementation((cb) => cb);
  cache.keepAlive.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

function connectionError() {
  return Object.assign(new Error('CONNECT_TIMEOUT'), { code: 'CONNECT_TIMEOUT' });
}

describe('cachedQuery attempt budget', () => {
  it('retains an already-started fill after returning a stale response', async () => {
    let finish!: (value: string) => void;
    const cb = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    cache.factory.mockImplementation((run) => async () => { void run(); return 'stale'; });
    await expect(cachedQuery(cb, ['background'], {})()).resolves.toBe('stale');
    expect(cache.keepAlive).toHaveBeenCalledOnce();
    let completed = false;
    const retained = cache.keepAlive.mock.calls[0]![0].then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    finish('fresh');
    await retained;
    expect(completed).toBe(true);
    expect(cb).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains a failed background fill only through its existing deadline', async () => {
    let owner!: AbortSignal;
    let failure!: Promise<unknown>;
    cache.factory.mockImplementation((run) => async () => {
      failure = run().catch((error: unknown) => error);
      return 'stale';
    });
    const cb = vi.fn(async () => { owner = currentQueryAbortSignal()!; return new Promise(() => {}); });
    await expect(cachedQuery(cb, ['background-timeout'], {})()).resolves.toBe('stale');
    expect(cache.keepAlive).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(cache.keepAlive.mock.calls[0]![0]).resolves.toBeUndefined();
    expect(await failure).toMatchObject({ name: 'QueryDeadlineError' });
    expect(owner.aborted).toBe(true);
    expect(cb).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled fill independently of the viewer and never duplicates it at the soft deadline', async () => {
    let owner!: AbortSignal;
    const cb = vi.fn(async () => {
      owner = currentQueryAbortSignal()!;
      return new Promise(() => {});
    });
    let fill!: Promise<unknown>;
    const request = withQueryDeadline(1000, async () => {
      fill = cachedQuery(cb, ['stalled-fill'], {})().catch((error: unknown) => error);
      return fill;
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    await request;
    expect(owner.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(9000);
    expect(await fill).toBeInstanceOf(Error);
    expect(owner.aborted).toBe(true);
    expect(cb).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('forwards arguments and clears the deadline when a read finishes normally', async () => {
    const cb = vi.fn(async (key: string, count: number) => `${key}:${count}`);
    const read = cachedQuery(cb, ['normal'], { revalidate: 15 });
    await expect(read('x', 2)).resolves.toBe('x:2');
    expect(cb).toHaveBeenCalledWith('x', 2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(console.warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still escapes a cache lookup that never starts the callback', async () => {
    cache.factory.mockImplementation(() => () => new Promise(() => {}));
    const cb = vi.fn(async () => 'direct');
    const pending = cachedQuery(cb, ['stuck'], { revalidate: 15 })();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(cb).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('direct');
    expect(cb).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('stuck'));
  });

  it('reuses a fallback result when the cache starts its callback late', async () => {
    cache.factory.mockImplementation((cb) => (...args: unknown[]) =>
      new Promise((resolve) => setTimeout(() => resolve(cb(...args)), 6_000)));
    const cb = vi.fn(async (key: string) => key);
    const pending = cachedQuery(cb, ['late'], { revalidate: 15 })('first');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBe('first');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('allows one direct attempt when the cache fails before the callback starts', async () => {
    cache.factory.mockImplementation(() => async () => { throw connectionError(); });
    const cb = vi.fn(async () => 'recovered');
    await expect(cachedQuery(cb, ['cache-error'], {})()).resolves.toBe('recovered');
    expect(cb).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('connection error from cache path'),
      expect.stringContaining('CONNECT_TIMEOUT'),
    );
  });

  it('propagates a cache-path statement timeout without starting a direct read', async () => {
    const error = Object.assign(new Error('statement timeout'), { code: '57014' });
    cache.factory.mockImplementation(() => async () => { throw error; });
    const cb = vi.fn();
    await expect(cachedQuery(cb, ['statement-timeout'], {})()).rejects.toBe(error);
    expect(cb).not.toHaveBeenCalled();
    expect(cache.keepAlive).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry a failed direct read after escaping a stuck cache lookup', async () => {
    cache.factory.mockImplementation(() => () => new Promise(() => {}));
    const error = connectionError();
    const cb = vi.fn(async () => { throw error; });
    const pending = expect(cachedQuery(cb, ['direct-error'], {})()).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    expect(cb).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['CONNECT_TIMEOUT', 'ECONNRESET', '57014'])('does not replay a callback failure %s', async (code) => {
    const error = Object.assign(new Error(code), { code });
    const cb = vi.fn(async () => { throw error; });
    await expect(cachedQuery(cb, ['read-error'], {})()).rejects.toBe(error);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not reuse invocation state across concurrent argument sets', async () => {
    const cb = vi.fn(async (id: string) => id);
    const read = cachedQuery(cb, ['isolated'], {});
    await expect(Promise.all([read('one'), read('two')])).resolves.toEqual(['one', 'two']);
    expect(cb).toHaveBeenCalledTimes(2);
  });

});

describe('cachedQueryWithFill', () => {
  it('pairs a stale answer with the refresh the cache already started, never a second callback', async () => {
    let finish!: (value: string) => void;
    const cb = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    cache.factory.mockImplementation((run) => async () => { void run(); return 'stale'; });
    const { value, fill } = await cachedQueryWithFill(cb, ['paired'], {})();
    expect(value).toBe('stale');
    const fresh = fill();
    finish('fresh');
    await expect(fresh).resolves.toBe('fresh');
    expect(cb).toHaveBeenCalledOnce();
    expect(cache.keepAlive).toHaveBeenCalledOnce();
  });

  it('starts the one memoized, retained attempt when the cache started none', async () => {
    const cb = vi.fn(async () => 'fresh');
    cache.factory.mockImplementation(() => async () => 'stale');
    const { value, fill } = await cachedQueryWithFill(cb, ['unstarted'], {})();
    expect(value).toBe('stale');
    expect(cb).not.toHaveBeenCalled();
    const first = fill();
    expect(fill()).toBe(first);
    await expect(first).resolves.toBe('fresh');
    expect(cb).toHaveBeenCalledOnce();
    expect(cache.keepAlive).toHaveBeenCalledOnce();
  });

  it('leaves cachedQuery returning the plain value', async () => {
    cache.factory.mockImplementation((run) => run);
    await expect(cachedQuery(async () => 'plain', ['plain'], {})()).resolves.toBe('plain');
  });
});

describe('cachedQuery in a metered D1 request', () => {
  // Each statement reports the rows its SQL text names.
  const binding = {
    prepare: (sql: string) => ({ sql, bind() { return this; } }),
    batch: async (statements: { sql: string }[]) => statements.map((s) => ({ success: true, results: [], meta: { rows_read: Number(s.sql), rows_written: 0 } })),
  } as unknown as NativeWebBinding;
  const options = { namespace: 'cached-query-test', textProfile: NATIVE_TEXT_PROFILE_ID, similarityThreshold: NATIVE_SIMILARITY_THRESHOLD };

  it('holds the request settle open for a stale refill that outlives the body, and counts it pending', async () => {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    cache.factory.mockImplementation((run) => async () => { void run().catch(() => {}); return 'stale'; });
    const read = cachedQuery(async () => {
      const b = currentNativeWebContext()!.binding;
      await b.batch([b.prepare('7')]);
      // Work between two statements, when no statement is in flight.
      await paused;
      await b.batch([b.prepare('11')]);
      return 'fresh';
    }, ['native-refill'], {});
    let settled!: NativeUsageSettled;
    const response = await withNativeWebResponse(
      { binding, ...options, search: { state: 'admitted', ceilingRows: 1000, retryAfterSeconds: 60 } },
      async () => new Response(await read()), (_violation, _usage, wait) => { settled = wait; });
    expect(await response.text()).toBe('stale');
    // A wait that times out while the refill runs is not a complete count.
    const early = settled(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await early).toEqual({ rowsRead: 7, statements: 1, pending: 1, unknown: 0 });
    const final = settled(25_000);
    resume();
    expect(await final).toEqual({ rowsRead: 18, statements: 2, pending: 0, unknown: 0 });
  });
});
