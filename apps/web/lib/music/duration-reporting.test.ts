import { describe, expect, it, vi } from 'vitest';
import { createDurationReporter, type DurationReportResult } from './duration-reporting';

const input = { performanceId: '00000000-0000-4000-8000-000000000001', durationSeconds: 180 };
const ok: DurationReportResult = { ok: true, updated: true };
const tick = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

describe('duration observation admission', () => {
  it('never sends for guests, unresolved identities or confirmed ordinary viewers', async () => {
    const send = vi.fn(async () => ok);
    const reporter = createDurationReporter(send);
    await reporter.report(input);
    reporter.setIdentity('viewer');
    await reporter.report(input);
    expect(send).not.toHaveBeenCalled();
    reporter.confirmIdentity('viewer', false);
    await reporter.report(input);
    expect(send).not.toHaveBeenCalled();
  });
  it('flushes an initial observation only after existing profile confirmation and deduplicates', async () => {
    const send = vi.fn(async () => ok);
    const reporter = createDurationReporter(send);
    reporter.setIdentity('admin');
    await reporter.report(input);
    reporter.confirmIdentity('admin', true);
    await tick();
    await reporter.report(input);
    expect(send).toHaveBeenCalledOnce();
  });
  it('suspends a forbidden identity until a new authoritative confirmation', async () => {
    const send = vi.fn(async (): Promise<DurationReportResult> => ({ ok: false, code: 'FORBIDDEN', error: 'Admin only.' }));
    const reporter = createDurationReporter(send);
    reporter.setIdentity('admin'); reporter.confirmIdentity('admin', true);
    await reporter.report(input);
    await reporter.report({ ...input, durationSeconds: 181 });
    expect(send).toHaveBeenCalledOnce();
    reporter.confirmIdentity('admin', true);
    await reporter.report(input);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it.each(['transport', 'rate-limit'])('bounds %s failures without an automatic retry', async (failure) => {
    let now = 0;
    const send = vi.fn(async (): Promise<DurationReportResult> => {
      if (failure === 'transport') throw new Error('offline');
      return { ok: false, code: 'RATE_LIMITED', error: 'Slow down.' };
    });
    const reporter = createDurationReporter(send, () => now);
    reporter.setIdentity('admin'); reporter.confirmIdentity('admin', true);
    await reporter.report(input);
    await reporter.report({ ...input, durationSeconds: 181 });
    expect(send).toHaveBeenCalledOnce();
    now = 300001;
    await tick();
    expect(send).toHaveBeenCalledOnce();
    await reporter.report(input);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('ignores late denials from an old identity and drops its pending observations', async () => {
    let finish!: (result: DurationReportResult) => void;
    const send = vi.fn(async (): Promise<DurationReportResult> => ok)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const reporter = createDurationReporter(send);
    reporter.setIdentity('a'); reporter.confirmIdentity('a', true);
    const pending = reporter.report(input);
    reporter.setIdentity('b'); reporter.confirmIdentity('b', true);
    finish({ ok: false, code: 'FORBIDDEN', error: 'Old identity denied.' });
    await pending;
    await reporter.report(input);
    expect(send).toHaveBeenCalledTimes(2);
    reporter.setIdentity('c'); await reporter.report(input);
    reporter.setIdentity('d'); reporter.confirmIdentity('d', true);
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('coalesces concurrent observations with one in-flight request and one latest value', async () => {
    let finish!: (result: DurationReportResult) => void;
    const send = vi.fn(async (_value: typeof input): Promise<DurationReportResult> => ok)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const reporter = createDurationReporter(send);
    reporter.setIdentity('a'); reporter.confirmIdentity('a', true);
    const pending = reporter.report(input);
    await reporter.report({ ...input, durationSeconds: 181 });
    await reporter.report({ ...input, durationSeconds: 182 });
    expect(send).toHaveBeenCalledOnce();
    finish(ok); await pending; await tick();
    expect(send.mock.calls.map(([value]) => value.durationSeconds)).toEqual([180, 182]);
  });
});
