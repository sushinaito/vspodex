import { expect, it, vi } from 'vitest';

const execute = vi.hoisted(() => vi.fn());
vi.mock('./db', () => ({ db: () => ({ execute }) }));
vi.mock('./sentry', () => ({ sentryEnabled: false }));
vi.mock('./log', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { tickDailyJob } from './durable-schedule';

it('does not start a daily job when shutdown arrives while its claim is pending', async () => {
  const ctrl = new AbortController();
  let resolve!: (rows: { claimed_at: string }[]) => void;
  execute.mockReturnValue(new Promise<{ claimed_at: string }[]>((done) => { resolve = done; }));
  const run = vi.fn(async () => {});
  const pending = tickDailyJob({ name: 'late-claim', atUtc: { hour: 0, minute: 0 }, run }, ctrl.signal);
  expect(execute).toHaveBeenCalledTimes(1);
  ctrl.abort();
  resolve([{ claimed_at: '2026-09-05 00:00:00.123456+00' }]);
  await pending;
  expect(run).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1); // Leave the slot reclaimable; no completion write.
});
