import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('./db', () => ({ db: () => ({}) }));
vi.mock('@tsukimi/db', async importOriginal => ({
  ...await importOriginal<typeof import('@tsukimi/db')>(),
  readYouTubeQuotaBudget: mocks.read,
}));
import { createQuotaSnapshotGetter, getQuotaSnapshot } from './quota';
import { decidePollQuota } from './poll-quota';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('keeps optional jobs restricted against the background allowance while polls are paced, and refreshes once at reset', async () => {
  vi.useFakeTimers();
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', '60000');
  vi.setSystemTime(new Date('2026-09-22T06:59:59Z'));
  mocks.read.mockResolvedValueOnce({unitsUsed:44_000,backgroundUnitsUsed:41_000})
    .mockResolvedValueOnce({unitsUsed:2,backgroundUnitsUsed:0});
  const snapshot = await getQuotaSnapshot();
  expect(snapshot.mode).toBe('live-only');
  expect(snapshot.backgroundUnitsUsed).toBe(41_000);
  expect(decidePollQuota(snapshot, {batch:8, tickMs:30_000}).mode).toBe('normal');
  expect((await getQuotaSnapshot()).mode).toBe('live-only');
  expect(mocks.read).toHaveBeenCalledTimes(1);
  vi.setSystemTime(new Date('2026-09-22T07:00:00Z'));
  expect((await getQuotaSnapshot()).mode).toBe('normal');
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(mocks.read.mock.calls.map(call => call[1])).toEqual(['2026-09-21', '2026-09-22']);
});

// Poll-tick prelude (R4): a sample primed from the tick batch makes the next
// snapshot a cache hit with the same throttle policy; nothing is read.
it('a primed same-day sample is the next snapshot, with the same policy and no read', async () => {
  vi.useFakeTimers();
  vi.stubEnv('YOUTUBE_DAILY_QUOTA_LIMIT', '60000');
  vi.setSystemTime(new Date('2026-10-03T12:00:00Z'));
  const read = vi.fn(async () => ({ unitsUsed: 1, backgroundUnitsUsed: 0 }));
  const snapshot = createQuotaSnapshotGetter(read);
  const early = snapshot.mark(); // a prelude sent before the one below settles
  const sentAt = Date.now(), mark = snapshot.mark();
  vi.setSystemTime(sentAt + 300);
  expect(snapshot.prime({ unitsUsed: 44_000, backgroundUnitsUsed: 41_000, usageDate: '2026-10-03' }, sentAt, mark)).toBe(true);
  expect(await snapshot()).toMatchObject({ unitsUsed: 44_000, backgroundUnitsUsed: 41_000, mode: 'live-only', usageDate: '2026-10-03' });
  expect(read).not.toHaveBeenCalled();
  expect(snapshot.prime({ unitsUsed: 9, backgroundUnitsUsed: 9, usageDate: '2026-10-02' }, Date.now(), snapshot.mark())).toBe(false);
  // Sent before the cached sample settled: merged, never lowering what was seen.
  expect(snapshot.prime({ unitsUsed: 9, backgroundUnitsUsed: 9, usageDate: '2026-10-03' }, sentAt - 1, early)).toBe(true);
  expect(await snapshot()).toMatchObject({ unitsUsed: 44_000, backgroundUnitsUsed: 41_000, mode: 'live-only' });
  expect(read).not.toHaveBeenCalled();
});
