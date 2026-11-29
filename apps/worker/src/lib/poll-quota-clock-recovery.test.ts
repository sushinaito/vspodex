import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('./db', () => ({ db: () => ({}) }));
vi.mock('@tsukimi/db', async importOriginal => ({
  ...await importOriginal<typeof import('@tsukimi/db')>(),
  readYouTubeQuotaBudget: mocks.read,
}));

beforeEach(() => {
  vi.resetModules();
  mocks.read.mockReset();
  vi.useFakeTimers();
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', '60000');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

// A browser cannot safely exhaust hosted quota. Only the ledger is synthetic:
// exercise the actual cache -> worker snapshot -> pacer path with a clock jump.
it.each([false, true])('refreshes corrected-clock accounting and preserves the incident budget (future read fails: %s)', async futureReadFails => {
  const start = Date.parse('2026-09-27T05:00:00Z');
  const reset = Date.parse('2026-09-27T07:00:00Z');
  const future = reset - 60_000;
  vi.setSystemTime(start);
  const { getQuotaSnapshot } = await import('./quota');
  const { createPollQuotaPacer } = await import('./poll-quota');
  const pacer = createPollQuotaPacer();
  let ordinary = 49_318, status = 0, denied = 0, worstAge = 0;
  const last = Array.from({ length: 33 }, () => start);
  let failedReadPending = futureReadFails;
  mocks.read.mockImplementation(async () => {
    if (failedReadPending && Date.now() === future) {
      failedReadPending = false;
      return { unitsUsed: Infinity, backgroundUnitsUsed: Infinity };
    }
    return { unitsUsed: ordinary + status, backgroundUnitsUsed: ordinary };
  });

  for (let actual = start; actual < reset; actual += 30_000) {
    vi.setSystemTime(actual === start + 30_000 ? future : actual);
    const snapshot = await getQuotaSnapshot();
    if (actual === start + 60_000) {
      expect(mocks.read).toHaveBeenCalledTimes(3);
      expect(snapshot.backgroundUnitsUsed).toBe(ordinary);
      expect(Number.isFinite(snapshot.unitsUsed)).toBe(true);
      // Correction replaces the entry; an immediate repeat still reuses it.
      expect(await getQuotaSnapshot()).toEqual(snapshot);
      expect(mocks.read).toHaveBeenCalledTimes(3);
    }
    const count = pacer.take(snapshot, { batch: 8, tickMs: 30_000 });
    expect(count).toBeGreaterThanOrEqual(0);
    expect(count).toBeLessThanOrEqual(8);
    const selected = last.map((time, id) => ({ time, id }))
      .sort((a, b) => a.time - b.time || a.id - b.id).slice(0, count);
    for (const row of selected) {
      if (ordinary + 3 > 50_680) { denied++; continue; }
      ordinary += 3;
      last[row.id] = actual;
    }
    status += 2;
    worstAge = Math.max(worstAge, ...last.map(time => actual - time));
  }
  expect(mocks.read).toHaveBeenCalledTimes((reset - start) / 30_000);
  expect(denied).toBe(0);
  expect(ordinary).toBeLessThan(50_680);
  // Historical pre-reservation spending, then a mid-day cap reduction.
  expect(worstAge).toBeLessThanOrEqual(660_000);
  expect(last.every(time => time >= reset - 660_000)).toBe(true);
});
