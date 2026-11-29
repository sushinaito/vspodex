import { describe, expect, it, vi } from 'vitest';
import { COLLAB_BURST_BYTES, COLLAB_FILL_MAX_BYTES, COLLAB_FILL_MIN_BYTES, CollabRefreshThrottled, createCollabRefreshCache } from './refresh-cache';
import { COLLAB_CACHE_MS } from './refresh';
import { currentQueryAbortSignal } from '@tsukimi/db';

describe('collaborator refresh cache', () => {
  it('expires a pending fill, keeps failure backoff, and admits a fresh fill after backoff', async () => {
    vi.useFakeTimers();
    try {
      let owner!: AbortSignal;
      const load = vi.fn(async () => {
        owner = currentQueryAbortSignal()!;
        return new Promise(() => {});
      });
      const cached = createCollabRefreshCache(load);
      const first = cached('stalled');
      const result = first.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6000);
      expect(await result).toBeInstanceOf(Error);
      expect(owner.aborted).toBe(true);
      expect(cached('stalled')).toBe(first);
      load.mockResolvedValue('recovered');
      await vi.advanceTimersByTimeAsync(COLLAB_CACHE_MS);
      await expect(cached('stalled')).resolves.toBe('recovered');
      expect(load).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('coalesces concurrent reads and retains results for two minutes after completion', async () => {
    let now = 0;
    let resolve!: (value: number) => void;
    const load = vi.fn(
      () =>
        new Promise<number>((r) => {
          resolve = r;
        }),
    );
    const cached = createCollabRefreshCache(load, () => now);
    const first = cached('stream');
    expect(cached('stream')).toBe(first);
    await Promise.resolve();
    now = COLLAB_CACHE_MS * 2;
    expect(cached('stream')).toBe(first); // timeout callers cannot multiply SQL
    expect(load).toHaveBeenCalledTimes(1);
    resolve(1);
    await first;
    now += COLLAB_CACHE_MS - 1;
    expect(cached('stream')).toBe(first);
    now++;
    expect(cached('stream')).not.toBe(first);
  });
  it('coalesces failures during backoff instead of caching an empty success', async () => {
    const load = vi.fn().mockRejectedValue(new Error('offline'));
    const cached = createCollabRefreshCache(load);
    await expect(cached('a')).rejects.toThrow('offline');
    await expect(cached('a')).rejects.toThrow('offline');
    expect(load).toHaveBeenCalledTimes(1);
  });
  it('never evicts pending fills to admit more than 64 keys', async () => {
    let now = 0;
    const cached = createCollabRefreshCache(() => new Promise(() => {}), () => now);
    for (let i = 0; i < 64; i++) {
      now += COLLAB_CACHE_MS;
      void cached(String(i));
    }
    await expect(cached('overflow')).rejects.toThrow('cache full');
  });
  it('keeps ten small hot streams updating for six hours without a daily lockout', async () => {
    let now = 0;
    const load = vi.fn(async (_id: string, record: (bytes: number) => void) => {
      record(2048);
      record(4096);
      record(2048);
      return now;
    });
    const cached = createCollabRefreshCache(load, () => now);
    for (let round = 0; round < 180; round++) {
      now = round * COLLAB_CACHE_MS;
      for (let stream = 0; stream < 10; stream++)
        await expect(cached(String(stream))).resolves.toBe(now);
    }
    expect(load).toHaveBeenCalledTimes(1800);
  });
  it('reserves bytes before concurrent fills and resumes after the advertised refill', async () => {
    let now = 0;
    const load = vi.fn(async (_id: string, record: (bytes: number) => void) => {
      record(COLLAB_FILL_MAX_BYTES);
      return 1;
    });
    const cached = createCollabRefreshCache(load, () => now);
    const admitted = Math.floor(COLLAB_BURST_BYTES / COLLAB_FILL_MAX_BYTES);
    const pending = Array.from({ length: admitted }, (_, i) => cached(String(i)));
    const error = await cached('overflow').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CollabRefreshThrottled);
    await Promise.all(pending);
    const delay = (error as CollabRefreshThrottled).retryAfterSeconds * 1000;
    expect(delay).toBeLessThanOrEqual(COLLAB_CACHE_MS);
    now += delay - 1;
    await expect(cached('overflow')).rejects.toBeInstanceOf(CollabRefreshThrottled);
    now++;
    await expect(cached('overflow')).resolves.toBe(1);
    expect(load).toHaveBeenCalledTimes(admitted + 1);
  });
  it('charges a floor for tiny reads and retains full reservations on failed/unmeasured reads', async () => {
    let now = 0;
    const load = vi.fn(async (_id: string, record: (bytes: number) => void) => {
      record(2);
      return 1;
    });
    const cached = createCollabRefreshCache(load, () => now);
    for (let i = 0; i < 64; i++) await cached(String(i));
    now += COLLAB_CACHE_MS;
    const admitted = Math.floor((COLLAB_BURST_BYTES - 64 * COLLAB_FILL_MIN_BYTES) / COLLAB_FILL_MAX_BYTES) + 1;
    load.mockImplementation(async () => { throw new Error('offline'); });
    for (let i = 0; i < admitted; i++) await expect(cached(String(i))).rejects.toThrow('offline');
    await expect(cached('overflow')).rejects.toBeInstanceOf(CollabRefreshThrottled);
  });
  it('bounds sustained worst-case reads by burst plus replenishment, including midnight', async () => {
    let now = 86_300_000;
    const start = now;
    let charged = 0;
    const load = vi.fn(async (_id: string, record: (bytes: number) => void) => {
      charged += COLLAB_FILL_MAX_BYTES;
      record(COLLAB_FILL_MAX_BYTES);
      return 1;
    });
    const cached = createCollabRefreshCache(load, () => now);
    for (let attempt = 0; attempt < 1000; attempt++) {
      now = start + attempt * 1000;
      await cached(String(attempt)).catch(() => undefined);
      expect(charged).toBeLessThanOrEqual(COLLAB_BURST_BYTES + (now - start) * COLLAB_FILL_MAX_BYTES / COLLAB_CACHE_MS);
    }
  });
  it('rejects invalid or oversized measured rows before proceeding with a fill', async () => {
    const after = vi.fn();
    const cached = createCollabRefreshCache(async (_id, record) => {
      record(COLLAB_FILL_MAX_BYTES + 1);
      after();
      return 1;
    });
    await expect(cached('large')).rejects.toThrow('SQL payload budget');
    expect(after).not.toHaveBeenCalled();
  });
});

it('a changed revision gets fresh data while identical revisions coalesce under the same byte budget', async () => {
  let value = 'old';
  const load = vi.fn(async (_id: string, record: (bytes: number) => void) => { record(1024); return value; });
  const cached = createCollabRefreshCache(load);
  expect(await cached('host', 'a')).toBe('old');
  value = 'new';
  expect(await cached('host', 'a')).toBe('old');
  expect(await cached('host', 'b')).toBe('new');
  expect(await cached('host', 'b')).toBe('new');
  expect(load).toHaveBeenCalledTimes(2);
});
