import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
const mocks = vi.hoisted(() => ({ execute: vi.fn(), warn: vi.fn() }));
vi.mock('./db', () => ({ db: () => ({ execute: mocks.execute }) }));
vi.mock('./sentry', () => ({ sentryEnabled: false }));
vi.mock('./log', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: mocks.warn } }));
import { tickDailyJob, type DailyJobSpec } from './durable-schedule';

const dialect = new PgDialect();
const claim = '2026-09-05 08:30:00.123456+00';
const job = (run: DailyJobSpec['run'] = vi.fn().mockResolvedValue(undefined)): DailyJobSpec => ({ name: 'test-job', atUtc: { hour: 8, minute: 30 }, run });
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-05T09:00:00Z')); vi.resetAllMocks(); });
afterEach(() => { vi.useRealTimers(); });

function queries() { return mocks.execute.mock.calls.map(([query]) => dialect.sqlToQuery(query as SQL)); }

describe('daily job claim ownership', () => {
  it('preserves the exact claim timestamp and fences completion without another query', async () => {
    mocks.execute.mockResolvedValueOnce([{ claimed_at: claim }]).mockResolvedValueOnce([{ job_name: 'test-job' }]);
    const spec = job();
    await tickDailyJob(spec, new AbortController().signal);
    expect(spec.run).toHaveBeenCalledTimes(1);
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    const [take, finish] = queries();
    expect(take!.sql).toContain('worker_job_run.slot_at = EXCLUDED.slot_at');
    expect(take!.sql).toContain('RETURNING last_started_at::text AS claimed_at');
    expect(finish!.sql).toContain('AND slot_at =');
    expect(finish!.sql).toContain('AND last_started_at =');
    expect(finish!.sql).toContain("AND last_status = 'running'");
    expect(finish!.params).toContain(claim);
    expect(finish!.params).toContain('2026-09-05T08:30:00.000Z');
  });

  it('does not run work when another process owns the slot', async () => {
    mocks.execute.mockResolvedValue([]);
    const spec = job();
    await tickDailyJob(spec, new AbortController().signal);
    expect(spec.run).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('does not report a superseded completion as a successful finish', async () => {
    mocks.execute.mockResolvedValueOnce([{ claimed_at: claim }]).mockResolvedValueOnce([]);
    await tickDailyJob(job(), new AbortController().signal);
    expect(mocks.warn).toHaveBeenCalledWith('durable-schedule: completion ignored; claim superseded', { job: 'test-job' });
  });

  it('uses the same ownership fence when recording a failure', async () => {
    mocks.execute.mockResolvedValueOnce([{ claimed_at: claim }]).mockResolvedValueOnce([]);
    await tickDailyJob(job(vi.fn().mockRejectedValue(new Error('failed'))), new AbortController().signal);
    const finish = queries()[1]!;
    expect(finish.params).toContain('failed');
    expect(finish.params).toContain(claim);
    expect(finish.sql).toContain('AND last_started_at =');
    expect(finish.sql).toContain('AND slot_at =');
  });

  it.each(['return', 'reject'] as const)('leaves an aborted %s reclaimable rather than marking it failed', async (mode) => {
    const ctrl = new AbortController();
    mocks.execute.mockResolvedValueOnce([{ claimed_at: claim }]);
    await tickDailyJob(job(vi.fn(async () => { ctrl.abort(); if (mode === 'reject') throw new Error('aborted'); })), ctrl.signal);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('does no work with an already-aborted signal', async () => {
    await tickDailyJob(job(), AbortSignal.abort());
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
