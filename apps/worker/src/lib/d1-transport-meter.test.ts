/**
 * Worker request meter (R6). It only observes: one event per D1 HTTPS attempt,
 * counted under the producer label active when the attempt settled. Hourly it
 * logs the hour with a monthly projection and warns above the threshold.
 */
import { describe, expect, it, vi } from 'vitest';
import { D1DeadlineError, withD1YouTubeCommit } from '@tsukimi/db/d1';
import {
  attachD1TransportMeter, createD1TransportMeter, currentD1Label, d1MonthlyRequestWarn,
  withD1Label, DEFAULT_D1_MONTHLY_REQUEST_WARN, type D1DispatchEvent,
} from './d1-transport-meter';

const H = 3_600_000;
const event = (over: Partial<D1DispatchEvent> = {}): D1DispatchEvent => ({ mode: 'batch', statements: 3, bytes: 100, ok: true, ms: 12, ...over });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function meterAt(start = Date.parse('2026-10-03T00:00:00Z'), warnMonthlyRequests = DEFAULT_D1_MONTHLY_REQUEST_WARN) {
  let now = start;
  const log = { info: vi.fn(), warn: vi.fn() };
  const meter = createD1TransportMeter({ now: () => now, warnMonthlyRequests, log });
  return { meter, log, advance: (ms: number) => { now += ms; }, at: () => now };
}

describe('D1 transport meter', () => {
  it('withD1Label is a plain call, with no label, until a meter is attached', async () => {
    vi.resetModules();
    const fresh = await import('./d1-transport-meter');
    const marker = {};
    expect(fresh.withD1Label('poll', () => marker)).toBe(marker);
    expect(fresh.withD1Label('poll', () => fresh.currentD1Label())).toBeUndefined();
    const failure = new Error('fixture');
    expect(() => fresh.withD1Label('poll', () => { throw failure; })).toThrow(failure);
    await expect(fresh.withD1Label('poll', async () => { await sleep(1); return fresh.currentD1Label(); })).resolves.toBeUndefined();
  });

  // Oct 30: a deadline line could not say which producer it stopped.
  it('names the producer on a D1 deadline raised inside its label, and leaves the message alone', async () => {
    attachD1TransportMeter(meterAt().meter);
    const failed = (run: () => Promise<unknown>) => run().then(() => { throw new Error('expected a rejection'); }, (err: unknown) => err as D1DeadlineError);
    const late = await failed(() => withD1Label('poll', () => withD1YouTubeCommit(0, async () => 'late')));
    expect(late).toBeInstanceOf(D1DeadlineError);
    expect(late.operation).toBe('poll');
    expect(late.message).toBe('Database operation exceeded 0ms');
    const silent = await failed(() => withD1Label('status', () => withD1YouTubeCommit(1, () => new Promise<never>(() => {}))));
    expect(silent.operation).toBe('status');
    const unlabeled = await failed(() => withD1YouTubeCommit(0, async () => 'late'));
    expect(unlabeled).toBeInstanceOf(D1DeadlineError);
    expect(unlabeled.operation).toBeUndefined();
  });

  it('labels survive awaits and fire-and-forget work, and never bleed between concurrent producers', async () => {
    const { meter } = meterAt();
    const observe = attachD1TransportMeter(meter);
    let background: Promise<void> | undefined;
    await Promise.all([
      withD1Label('poll', async () => {
        await sleep(2); observe(event());
        // Work started inside a label keeps it after the labelled call returns.
        background = (async () => { await sleep(5); observe(event({ statements: 1 })); })();
        await Promise.resolve(); observe(event());
      }),
      withD1Label('status', async () => {
        await sleep(1); observe(event({ ok: false }));
        await withD1Label('repair', async () => { await sleep(1); observe(event()); });
        expect(currentD1Label()).toBe('status');
        observe(event());
      }),
    ]);
    await background;
    observe(event());
    const { labels, total } = meter.snapshot();
    expect(Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, [v.requests, v.statements, v.failures]]))).toEqual({
      poll: [3, 7, 0], status: [2, 6, 1], repair: [1, 3, 0], unlabeled: [1, 3, 0],
    });
    expect(total).toEqual({ requests: 7, statements: 19, failures: 1, bytes: 700 });
  });

  it('logs each completed hour with a monthly projection (requests x 720) and per-label counts', () => {
    const { meter, log, advance } = meterAt();
    for (let n = 0; n < 10; n++) meter.record(event(), n < 6 ? 'poll' : 'chat');
    expect(meter.snapshot().lastHour).toBeNull();
    expect(log.info).not.toHaveBeenCalled();
    advance(H);
    meter.record(event(), 'poll');
    expect(log.info).toHaveBeenCalledTimes(1);
    const [message, fields] = log.info.mock.calls[0]!;
    expect(message).toBe('d1.transport: hourly');
    expect(fields).toMatchObject({ requests: 10, statements: 30, failures: 0, projectedMonthlyRequests: 7_200,
      warnMonthlyRequests: DEFAULT_D1_MONTHLY_REQUEST_WARN, labels: { poll: 6, chat: 4 } });
    const snapshot = meter.snapshot();
    expect(snapshot.lastHour).toMatchObject({ requests: 10, projectedMonthlyRequests: 7_200 });
    expect(snapshot.hour.requests).toBe(1);
    // A quiet stretch logs the last active hour once, then starts the current one.
    advance(5 * H);
    meter.record(event(), 'poll');
    expect(log.info).toHaveBeenCalledTimes(2);
    expect(log.info.mock.calls[1]![1]).toMatchObject({ requests: 1, projectedMonthlyRequests: 720 });
    expect(meter.snapshot().total.requests).toBe(12);
  });

  it('warns when the projection is above D1_MONTHLY_REQUEST_WARN, not at it', () => {
    const below = meterAt(0, 7_200);
    for (let n = 0; n < 10; n++) below.meter.record(event(), 'poll');
    below.advance(H); below.meter.snapshot();
    expect(below.log.warn).not.toHaveBeenCalled();
    expect(below.log.info).toHaveBeenCalledTimes(1);
    const above = meterAt(0, 7_199);
    for (let n = 0; n < 10; n++) above.meter.record(event(), 'poll');
    above.advance(H); above.meter.snapshot();
    expect(above.log.info).not.toHaveBeenCalled();
    expect(above.log.warn).toHaveBeenCalledWith('d1.transport: hourly', expect.objectContaining({
      projectedMonthlyRequests: 7_200, warnMonthlyRequests: 7_199, warning: expect.stringMatching(/D1_MONTHLY_REQUEST_WARN/) }));
  });

  it('parses the warning threshold strictly and falls back to 4.5M', () => {
    expect(DEFAULT_D1_MONTHLY_REQUEST_WARN).toBe(4_500_000);
    expect(d1MonthlyRequestWarn(undefined)).toBe(4_500_000);
    for (const raw of ['', '0', '-1', '1.5', 'abc', '1e400', ' 5']) expect(d1MonthlyRequestWarn(raw)).toBe(4_500_000);
    expect(d1MonthlyRequestWarn('2000000')).toBe(2_000_000);
  });

  it('reports per-label round-trip p50 and p99 from bounded samples, with no I/O', () => {
    const { meter } = meterAt();
    for (let n = 1; n <= 100; n++) meter.record(event({ ms: n }), 'status');
    for (let n = 0; n < 2000; n++) meter.record(event({ ms: 5 }), 'poll');
    const { labels } = meter.snapshot();
    expect(labels.status).toMatchObject({ requests: 100, p50Ms: 50, p99Ms: 99 });
    expect(labels.poll).toMatchObject({ requests: 2000, p50Ms: 5, p99Ms: 5 });
  });

  it('folds labels beyond the cap into one bucket and ignores malformed events', () => {
    const { meter } = meterAt();
    meter.record({ mode: 'all', statements: Number.NaN, bytes: -1, ok: true, ms: Number.NaN } as D1DispatchEvent, 'poll');
    for (let n = 0; n < 70; n++) meter.record(event(), 'label-' + n);
    const { labels, total } = meter.snapshot();
    // 64 named buckets ('poll' and label-0..62), then one shared bucket.
    expect(Object.keys(labels)).toHaveLength(65);
    expect(labels.other!.requests).toBe(7);
    expect(total.requests).toBe(71);
    expect(labels.poll).toMatchObject({ requests: 1, statements: 0, bytes: 0, p50Ms: null, p99Ms: null });
  });
});
