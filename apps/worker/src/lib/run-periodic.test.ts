import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPeriodic } from './run-periodic';

describe('runPeriodic', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('first run waits for firstRunDelayMs, then repeats every intervalMs', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    runPeriodic(fn, { label: 't', intervalMs: 1000, firstRunDelayMs: 50 });

    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('skips ticks while enabled() is false but keeps the schedule', async () => {
    let on = false;
    const fn = vi.fn().mockResolvedValue(undefined);
    runPeriodic(fn, { label: 't', intervalMs: 100, enabled: () => on });

    await vi.advanceTimersByTimeAsync(100);
    expect(fn).not.toHaveBeenCalled();
    on = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  // The guarantee is fixed-DELAY, not a skipped slot: while fn is in flight no
  // timer exists at all, and the next one is armed from the run's COMPLETION.
  // So a run 5x longer than the interval still yields exactly one successor,
  // and it lands intervalMs after the run ended rather than on a fixed grid.
  it('re-arms only after fn settles, so a slow fn cannot overlap itself', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fn = vi.fn().mockImplementationOnce(() => gate).mockResolvedValue(undefined);
    runPeriodic(fn, { label: 't', intervalMs: 100 });

    await vi.advanceTimersByTimeAsync(100); // first run starts, hangs on gate
    await vi.advanceTimersByTimeAsync(500); // 5 intervals pass — still no second run
    expect(fn).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    // Nothing yet: the successor is armed from completion, not from start.
    await vi.advanceTimersByTimeAsync(99);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('aborting the signal clears the pending timer, not just future runs', async () => {
    const ctrl = new AbortController();
    const fn = vi.fn().mockResolvedValue(undefined);
    runPeriodic(fn, {
      label: 't',
      intervalMs: 100,
      firstRunDelayMs: 100,
      signal: ctrl.signal,
    });

    // Abort before the first run is ever due: the armed timer must be cleared
    // outright, otherwise shutdown waits out the whole interval.
    ctrl.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fn).not.toHaveBeenCalled();
  });

  it('swallows errors and keeps scheduling', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    runPeriodic(fn, { label: 't', intervalMs: 100, firstRunDelayMs: 100 });

    await vi.advanceTimersByTimeAsync(100);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('stop() cancels the schedule', async () => {
    const fn = vi.fn().mockResolvedValue(undefined);
    const stop = runPeriodic(fn, { label: 't', intervalMs: 100 });

    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fn).not.toHaveBeenCalled();
  });

  // Worker request meter (R6): each run is counted under its existing label,
  // once a D1 transport meter is attached (native mode only).
  it('runs each task under its label for the D1 meter once one is attached', async () => {
    const meter = await import('./d1-transport-meter');
    const seen: Array<string | undefined> = [];
    const fn = vi.fn(async () => { seen.push(meter.currentD1Label()); await Promise.resolve(); seen.push(meter.currentD1Label()); });
    runPeriodic(fn, { label: 'clip sweep', intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([undefined, undefined]);
    meter.attachD1TransportMeter(meter.createD1TransportMeter({ log: { info: vi.fn(), warn: vi.fn() } }));
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.slice(2)).toEqual(['clip sweep', 'clip sweep']);
    expect(meter.currentD1Label()).toBeUndefined();
  });
});
