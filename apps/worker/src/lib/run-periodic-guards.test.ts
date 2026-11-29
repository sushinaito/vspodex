import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPeriodic } from './run-periodic';
import { log } from './log';

vi.mock('./log', () => ({ log: { error: vi.fn() } }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('runPeriodic guards', () => {
  it.each([NaN, Infinity, -Infinity, 0, -1, 0.5, 2_147_483_648])('rejects invalid interval %s before scheduling', (intervalMs) => {
    expect(() => runPeriodic(vi.fn(), { label: 'test', intervalMs })).toThrow(RangeError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([NaN, Infinity, -1, 0.5, 2_147_483_648])('rejects invalid initial delay %s before scheduling', (firstRunDelayMs) => {
    expect(() => runPeriodic(vi.fn(), { label: 'test', intervalMs: 1000, firstRunDelayMs })).toThrow(RangeError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not arm work or retain a listener for an already-aborted signal', () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const listen = vi.spyOn(ctrl.signal, 'addEventListener');
    const stop = runPeriodic(vi.fn(), { label: 'test', intervalMs: 1000, firstRunDelayMs: 60_000, signal: ctrl.signal });
    expect(vi.getTimerCount()).toBe(0);
    expect(listen).not.toHaveBeenCalled();
    stop();
    stop();
  });

  it('removes the abort listener when manually stopped', () => {
    const ctrl = new AbortController();
    const remove = vi.spyOn(ctrl.signal, 'removeEventListener');
    const stop = runPeriodic(vi.fn(), { label: 'test', intervalMs: 1000, signal: ctrl.signal });
    stop();
    expect(remove).toHaveBeenCalledWith('abort', stop);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('catches a throwing enable gate and retries only at the normal interval', async () => {
    const error = new Error('gate failed');
    const enabled = vi.fn().mockImplementationOnce(() => { throw error; }).mockReturnValue(true);
    const fn = vi.fn().mockResolvedValue(undefined);
    runPeriodic(fn, { label: 'test', intervalMs: 1000, firstRunDelayMs: 100, enabled });
    await vi.advanceTimersByTimeAsync(100);
    expect(log.error).toHaveBeenCalledWith('run-periodic: test failed', error);
    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not rearm if stopped during an in-flight job', async () => {
    let resolve!: () => void;
    const job = new Promise<void>((done) => { resolve = done; });
    const fn = vi.fn().mockReturnValue(job);
    const stop = runPeriodic(fn, { label: 'test', intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1);
    stop();
    resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts zero initial delay and the largest supported interval', () => {
    const stop = runPeriodic(vi.fn(), { label: 'test', intervalMs: 2_147_483_647, firstRunDelayMs: 0 });
    expect(vi.getTimerCount()).toBe(1);
    stop();
  });
});
