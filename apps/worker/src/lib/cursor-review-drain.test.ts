import { afterEach, expect, it, vi } from 'vitest';
vi.mock('./db', () => ({ db: vi.fn(() => { throw new Error('unexpected real connection'); }) }));
vi.mock('./log', () => ({ log: { warn: vi.fn() } }));
import { drainCursorReviews, cursorBatchDispatchEnabled, CURSOR_REVIEW_INTERVAL_MS } from './cursor-review-drain';

afterEach(() => vi.unstubAllEnvs());
it('does no database work while off, malformed, or aborted', async () => {
  const execute = vi.fn();
  for (const flag of ['', 'false', '1', 'TRUE']) {
    vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED',flag);
    await drainCursorReviews({ database: { execute } as never });
  }
  vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED','true');
  await drainCursorReviews({ database: { execute } as never, signal: AbortSignal.abort() });
  expect(execute).not.toHaveBeenCalled();
});
it('returns only dispatch counters at the fixed cadence', async () => {
  vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED','true');
  const execute = vi.fn().mockResolvedValue([{ result: { sent: 1, expired: 0 } }]);
  expect(await drainCursorReviews({ database: { execute } as never })).toEqual({ sent: 1, expired: 0 });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(86_400_000 / CURSOR_REVIEW_INTERVAL_MS).toBe(2880);
});
it('backs off schema/connection failures for five minutes', async () => {
  vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED','true');
  const execute = vi.fn().mockRejectedValue(new Error('missing migration'));
  let at = 10_000;
  const options = { database: { execute } as never, now: () => at };
  await drainCursorReviews(options);
  at += 299_999;
  await drainCursorReviews(options);
  expect(execute).toHaveBeenCalledTimes(1);
  at++;
  await drainCursorReviews(options);
  expect(execute).toHaveBeenCalledTimes(2);
});
it('holds native batch dispatch until the native reviewers are ready; PostgreSQL keeps the flag alone', () => {
  for (const flag of ['', 'false', '1', 'TRUE']) {
    vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED', flag);
    expect(cursorBatchDispatchEnabled()).toBe(false);
    expect(cursorBatchDispatchEnabled({ ready: true })).toBe(false);
  }
  vi.stubEnv('CURSOR_REVIEW_BATCH_ENABLED', 'true');
  // PostgreSQL mode passes no reviewer status: the flag alone decides, as before.
  expect(cursorBatchDispatchEnabled()).toBe(true);
  // A v2 run stops at ready=false, so a batch sent now spends a Cursor run and ends lease_expired.
  expect(cursorBatchDispatchEnabled({ ready: false })).toBe(false);
  expect(cursorBatchDispatchEnabled({ ready: true })).toBe(true);
});
