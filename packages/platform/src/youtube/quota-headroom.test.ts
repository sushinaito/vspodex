import { describe, it, expect, vi } from 'vitest';
import { makeQuotaUsageCache } from './quota-headroom';

describe('makeQuotaUsageCache', () => {
  it('caches both budget projections in the same read without confusing status with background spend', async () => {
    const readUnitsUsed=vi.fn(async()=>({unitsUsed:51260,backgroundUnitsUsed:50980}));
    const cache=makeQuotaUsageCache({readUnitsUsed,quotaDay:()=> '2026-09-26',now:()=>1000});
    expect(await cache.getUnitsUsed()).toEqual({unitsUsed:51260,backgroundUnitsUsed:50980,usageDate:'2026-09-26'});
    expect(await cache.getUnitsUsed()).toEqual({unitsUsed:51260,backgroundUnitsUsed:50980,usageDate:'2026-09-26'});
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });
  it('reuses the read within the TTL and re-reads once it elapses', async () => {
    let now = 1_000_000;
    const readUnitsUsed = vi
      .fn<(usageDate: string) => Promise<number>>()
      .mockResolvedValueOnce(12_000)
      .mockResolvedValueOnce(12_500);
    const cache = makeQuotaUsageCache({
      readUnitsUsed,
      quotaDay: () => '2026-08-25',
      now: () => now,
    });

    await expect(cache.getUnitsUsed()).resolves.toEqual({
      unitsUsed: 12_000,
      usageDate: '2026-08-25',
    });
    await expect(cache.getUnitsUsed()).resolves.toEqual({
      unitsUsed: 12_000,
      usageDate: '2026-08-25',
    });
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
    expect(readUnitsUsed).toHaveBeenCalledWith('2026-08-25');

    // Strict `< ttl` — at exactly 30s the entry is stale, matching the
    // worker/web caches this replaced.
    now += 30_000;
    await expect(cache.getUnitsUsed()).resolves.toEqual({
      unitsUsed: 12_500,
      usageDate: '2026-08-25',
    });
    expect(readUnitsUsed).toHaveBeenCalledTimes(2);
  });

  it('invalidates immediately on day roll even within the TTL', async () => {
    let day = '2026-08-25';
    const now = 1_000_000;
    const readUnitsUsed = vi
      .fn<(usageDate: string) => Promise<number>>()
      .mockResolvedValueOnce(48_000)
      .mockResolvedValueOnce(0);
    const cache = makeQuotaUsageCache({
      readUnitsUsed,
      quotaDay: () => day,
      now: () => now,
    });

    await expect(cache.getUnitsUsed()).resolves.toEqual({
      unitsUsed: 48_000,
      usageDate: '2026-08-25',
    });

    day = '2026-08-26';
    await expect(cache.getUnitsUsed()).resolves.toEqual({
      unitsUsed: 0,
      usageDate: '2026-08-26',
    });
    expect(readUnitsUsed).toHaveBeenCalledTimes(2);
    expect(readUnitsUsed).toHaveBeenNthCalledWith(2, '2026-08-26');
  });

  it('drops a cached entry on invalidate()', async () => {
    const readUnitsUsed = vi
      .fn<(usageDate: string) => Promise<number>>()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2);
    const cache = makeQuotaUsageCache({
      readUnitsUsed,
      quotaDay: () => '2026-08-25',
      now: () => 1_000_000,
    });

    await expect(cache.getUnitsUsed()).resolves.toMatchObject({ unitsUsed: 1 });
    cache.invalidate();
    await expect(cache.getUnitsUsed()).resolves.toMatchObject({ unitsUsed: 2 });
    expect(readUnitsUsed).toHaveBeenCalledTimes(2);
  });
});

// Worker poll-tick prelude (R4): the native worker reads the quota inside its
// tick batch and primes this cache. It takes a mark just before the batch is
// sent: marks and read settlements share one logical sequence, so ordering
// never depends on the wall clock (send times do not order database snapshots,
// and a clock correction can reorder wall-clock stamps). The web never primes,
// and an unprimed cache behaves exactly as above.
describe('makeQuotaUsageCache prime', () => {
  const sample = (unitsUsed: number, usageDate = '2026-10-03') => ({ unitsUsed, backgroundUnitsUsed: unitsUsed - 1, usageDate });
  type Counts = { unitsUsed: number; backgroundUnitsUsed: number };

  it('serves a same-day primed sample without a read until the TTL', async () => {
    let now = 1_000_000;
    const readUnitsUsed = vi.fn(async () => 7);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    expect(cache.prime(sample(400), now - 200, cache.mark())).toBe(true);
    now += 29_000;
    await expect(cache.getUnitsUsed()).resolves.toEqual(sample(400));
    expect(readUnitsUsed).not.toHaveBeenCalled();
    now += 1_000; // 30 s after the batch was sent
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 7, usageDate: '2026-10-03' });
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('accepts only a sample for the current Pacific day', async () => {
    const readUnitsUsed = vi.fn(async () => 7);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => 1_000_000 });
    expect(cache.prime(sample(400, '2026-10-02'), 1_000_000, cache.mark())).toBe(false);
    await expect(cache.getUnitsUsed()).resolves.toMatchObject({ unitsUsed: 7 });
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  // A sample is known to be newer only if it was sent after the cache's last
  // settlement; one that overlapped keeps the stricter count of each field.
  it('a prime sent before the cached sample settled never lowers it; one sent after replaces it', async () => {
    let now = 1_000_000;
    const readUnitsUsed = vi.fn(async () => 401);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const early = cache.mark(); // a prelude sent before the read below settles
    await cache.getUnitsUsed();
    expect(cache.prime(sample(400), now - 1, early)).toBe(true);
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 401, backgroundUnitsUsed: 401, usageDate: '2026-10-03' });
    now += 10;
    const overlapping = cache.mark(); // sent before the 402 sample below settles
    expect(cache.prime(sample(402), now - 9, cache.mark())).toBe(true); // sent after the cache settled
    await expect(cache.getUnitsUsed()).resolves.toEqual(sample(402));
    expect(cache.prime(sample(399), now - 20, overlapping)).toBe(true);
    await expect(cache.getUnitsUsed()).resolves.toEqual(sample(402));
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('a prelude whose snapshot predates an acknowledged read never lowers it, though it was sent later', async () => {
    let now = 1_000_000;
    let release!: (value: Counts) => void;
    const readUnitsUsed = vi.fn(() => new Promise<Counts>(resolve => { release = resolve; }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const a = cache.getUnitsUsed(); // read A is sent at M but reaches the database after the prelude
    now += 10; const sentAt = now, mark = cache.mark(); // the prelude is sent at M + 10 and reads 100/90 first
    now += 20;
    release({ unitsUsed: 101, backgroundUnitsUsed: 91 }); // A reads 101/91 after another admission
    await expect(a).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-03' });
    now += 10;
    expect(cache.prime({ unitsUsed: 100, backgroundUnitsUsed: 90, usageDate: '2026-10-03' }, sentAt, mark)).toBe(true);
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-03' });
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('a backward clock correction while a prelude is in flight never lets it lower a fresher read', async () => {
    let now = 1_000_000;
    let release!: (value: Counts) => void;
    const readUnitsUsed = vi.fn(() => new Promise<Counts>(resolve => { release = resolve; }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const sentAt = now, mark = cache.mark(); // the prelude is sent at M and reads 100/90
    now -= 500; // the wall clock is corrected back
    const b = cache.getUnitsUsed(); // read B is sent at M - 500
    now += 70;
    release({ unitsUsed: 101, backgroundUnitsUsed: 91 }); // B is acknowledged at M - 430
    await expect(b).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-03' });
    now += 730; // the clock passes the prelude's send stamp before its response arrives
    expect(cache.prime({ unitsUsed: 100, backgroundUnitsUsed: 90, usageDate: '2026-10-03' }, sentAt, mark)).toBe(true);
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-03' });
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('a sample sent after the cache settled replaces it even when lower, so a denied read or a mode change recovers', async () => {
    let now = 1_000_000;
    const readUnitsUsed = vi.fn(async () => ({ unitsUsed: Number.POSITIVE_INFINITY, backgroundUnitsUsed: Number.POSITIVE_INFINITY }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    expect(cache.prime(sample(500), now, cache.mark())).toBe(true);
    now += 30_000; // past the TTL: the next call reads, and that read is denied
    await expect(cache.getUnitsUsed()).resolves.toMatchObject({ unitsUsed: Number.POSITIVE_INFINITY });
    now += 5;
    expect(cache.prime(sample(300), now - 1, cache.mark())).toBe(true); // sent after the denied read settled
    await expect(cache.getUnitsUsed()).resolves.toEqual(sample(300));
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('a prime sent before a cached read settled never lowers either count', async () => {
    const now = 1_000_000;
    const cache = makeQuotaUsageCache({ readUnitsUsed: vi.fn(async () => ({ unitsUsed: 101, backgroundUnitsUsed: 90 })), quotaDay: () => '2026-10-03', now: () => now });
    const mark = cache.mark();
    await cache.getUnitsUsed();
    expect(cache.prime({ unitsUsed: 100, backgroundUnitsUsed: 95, usageDate: '2026-10-03' }, now, mark)).toBe(true);
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 95, usageDate: '2026-10-03' });
  });

  it('a read sent before a prime settled answers and keeps the stricter count of each field', async () => {
    const now = 1_000_000;
    let release!: (value: Counts) => void;
    const readUnitsUsed = vi.fn(() => new Promise<Counts>(resolve => { release = resolve; }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const pending = cache.getUnitsUsed();
    expect(cache.prime({ unitsUsed: 101, backgroundUnitsUsed: 90, usageDate: '2026-10-03' }, now, cache.mark())).toBe(true);
    release({ unitsUsed: 100, backgroundUnitsUsed: 95 });
    const stricter = { unitsUsed: 101, backgroundUnitsUsed: 95, usageDate: '2026-10-03' };
    await expect(pending).resolves.toEqual(stricter);
    await expect(cache.getUnitsUsed()).resolves.toEqual(stricter);
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('two preludes in flight together keep the stricter count of each field', async () => {
    const now = 1_000_000;
    const readUnitsUsed = vi.fn(async () => 7);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const first = cache.mark(), second = cache.mark();
    expect(cache.prime({ unitsUsed: 100, usageDate: '2026-10-03' }, now, first)).toBe(true);
    expect(cache.prime({ unitsUsed: 99, backgroundUnitsUsed: 99, usageDate: '2026-10-03' }, now, second)).toBe(true);
    // An absent background count is the total, as the worker getter reads it.
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 100, backgroundUnitsUsed: 100, usageDate: '2026-10-03' });
    expect(readUnitsUsed).not.toHaveBeenCalled();
  });

  // Round 2: the protection belongs to the cache, not to the primed entry.
  it('an older read still in flight never lowers a newer read that overlapped a primed sample', async () => {
    let now = 1_000_000;
    const releases: Array<(value: number) => void> = [];
    const readUnitsUsed = vi.fn(() => new Promise<number>(resolve => { releases.push(resolve); }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const a = cache.getUnitsUsed(); // read A is sent at M
    now += 1; const sentAt = now, mark = cache.mark(); // the prelude is sent at M + 1
    now += 1; const b = cache.getUnitsUsed(); // read B is sent at M + 2
    now += 1;
    expect(cache.prime({ unitsUsed: 101, usageDate: '2026-10-03' }, sentAt, mark)).toBe(true);
    const strictest = { unitsUsed: 102, backgroundUnitsUsed: 102, usageDate: '2026-10-03' };
    releases[1]!(102);
    await expect(b).resolves.toEqual(strictest);
    releases[0]!(100);
    await expect(a).resolves.toEqual(strictest);
    await expect(cache.getUnitsUsed()).resolves.toEqual(strictest);
    expect(readUnitsUsed).toHaveBeenCalledTimes(2);
  });

  it('a read for the previous quota day that lands after rollover never evicts the current day\'s newer sample', async () => {
    let now = 1_000_000, day = '2026-10-03';
    const releases: Array<(value: Counts) => void> = [];
    const readUnitsUsed = vi.fn(() => new Promise<Counts>(resolve => { releases.push(resolve); }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => day, now: () => now });
    const a = cache.getUnitsUsed(); // read A for October 3, just before Pacific midnight
    now += 110; day = '2026-10-04';
    const b = cache.getUnitsUsed(); // read B for October 4
    now += 10; const sentAt = now, mark = cache.mark(); // the prelude is sent for October 4
    now += 80;
    expect(cache.prime({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-04' }, sentAt, mark)).toBe(true);
    now += 50;
    releases[0]!({ unitsUsed: 59_000, backgroundUnitsUsed: 48_000 });
    await expect(a).resolves.toEqual({ unitsUsed: 59_000, backgroundUnitsUsed: 48_000, usageDate: '2026-10-03' });
    now += 50;
    releases[1]!({ unitsUsed: 100, backgroundUnitsUsed: 90 });
    // B was sent before the October 4 prime settled: it answers, and keeps, the stricter counts.
    await expect(b).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-04' });
    now += 50;
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 101, backgroundUnitsUsed: 91, usageDate: '2026-10-04' });
    expect(readUnitsUsed).toHaveBeenCalledTimes(2);
  });

  it('a never-primed cache keeps its last-arrival behaviour (the web and PostgreSQL never prime)', async () => {
    let now = 1_000_000;
    const releases: Array<(value: number) => void> = [];
    const readUnitsUsed = vi.fn(() => new Promise<number>(resolve => { releases.push(resolve); }));
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    const a = cache.getUnitsUsed();
    now += 2; const b = cache.getUnitsUsed();
    now += 1;
    releases[1]!(102); await b;
    releases[0]!(100); await a;
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 100, usageDate: '2026-10-03' });
    expect(readUnitsUsed).toHaveBeenCalledTimes(2);
  });

  it('after the clock steps back, a read replaces a future-stamped primed sample instead of re-reading every call', async () => {
    let now = 1_000_000;
    const readUnitsUsed = vi.fn(async () => 7);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => now });
    expect(cache.prime({ unitsUsed: 400, usageDate: '2026-10-03' }, now, cache.mark())).toBe(true);
    now -= 10_000; // a corrected clock: the primed sample is now in the future
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 7, usageDate: '2026-10-03' });
    now += 1_000;
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 7, usageDate: '2026-10-03' });
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('refuses a future or non-finite send time, and a mark it never issued', async () => {
    const readUnitsUsed = vi.fn(async () => 7);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => '2026-10-03', now: () => 1_000_000 });
    for (const sentAt of [1_000_001, Number.NaN, Number.POSITIVE_INFINITY]) expect(cache.prime(sample(400), sentAt, cache.mark())).toBe(false);
    const issued = cache.mark();
    for (const mark of [0, -1, 1.5, Number.NaN, issued + 1]) expect(cache.prime(sample(400), 1_000_000, mark)).toBe(false);
    await cache.getUnitsUsed();
    expect(readUnitsUsed).toHaveBeenCalledTimes(1);
  });

  it('drops a primed sample at rollover', async () => {
    let day = '2026-10-03';
    const readUnitsUsed = vi.fn(async () => 0);
    const cache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: () => day, now: () => 1_000_000 });
    expect(cache.prime(sample(48_000), 1_000_000, cache.mark())).toBe(true);
    day = '2026-10-04';
    await expect(cache.getUnitsUsed()).resolves.toEqual({ unitsUsed: 0, usageDate: '2026-10-04' });
    expect(readUnitsUsed).toHaveBeenCalledWith('2026-10-04');
  });

  it('a primed sample is copied, so a caller cannot mutate the cache', async () => {
    const cache = makeQuotaUsageCache({ readUnitsUsed: vi.fn(async () => 7), quotaDay: () => '2026-10-03', now: () => 1_000_000 });
    const usage = sample(400);
    cache.prime(usage, 1_000_000, cache.mark());
    usage.unitsUsed = 0;
    await expect(cache.getUnitsUsed()).resolves.toMatchObject({ unitsUsed: 400 });
  });
});
