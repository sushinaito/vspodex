import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryCache, useDebouncedJsonQuery } from './client-query';

vi.mock('react', () => ({
  useEffect: vi.fn(),
  useRef: vi.fn(),
  useState: (initial: unknown) => [initial, vi.fn()],
}));

let cleanup: (() => void) | void;
const fetchMock = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(useEffect).mockImplementation((setup) => { cleanup = setup(); });
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function options() {
  return { key: 'term', href: '/api/search?q=term', fallback: [] as string[], cache: createQueryCache<string[]>() };
}

describe('debounced query failure recovery', () => {
  it.each([429, 500, 503])('does not cache HTTP %s and allows a later user retry', async (status) => {
    const opts = options();
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status }));
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    expect(opts.cache.get(opts.key)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // No automatic retry loop.

    cleanup?.();
    fetchMock.mockResolvedValueOnce(Response.json(['recovered']));
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    expect(opts.cache.get(opts.key)).toEqual(['recovered']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('still caches a successful empty result', async () => {
    const opts = options();
    fetchMock.mockResolvedValue(Response.json([]));
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    expect(opts.cache.get(opts.key)).toEqual([]);
    cleanup?.();
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache a network rejection', async () => {
    const opts = options();
    fetchMock.mockRejectedValue(new Error('offline'));
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    expect(opts.cache.get(opts.key)).toBeUndefined();
  });

  it('does not cache malformed JSON', async () => {
    const opts = options();
    fetchMock.mockResolvedValue(new Response('not json'));
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    expect(opts.cache.get(opts.key)).toBeUndefined();
  });

  it('does not cache a response that arrives after cleanup', async () => {
    const opts = options();
    let resolve!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((done) => { resolve = done; }));
    useDebouncedJsonQuery(opts);
    await vi.advanceTimersByTimeAsync(90);
    cleanup?.();
    resolve(Response.json(['stale']));
    await vi.advanceTimersByTimeAsync(0);
    expect(opts.cache.get(opts.key)).toBeUndefined();
  });
});
