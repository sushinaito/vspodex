import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REQUIRED_READ_DEADLINE_MS, WatchReadTimeoutError, withRequiredReadDeadline } from './_required-deadline';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('required watch read containment', () => {
  it.each([null, { id: 'stream' }])('preserves a real result: %j', async (value) => {
    const run = vi.fn().mockResolvedValue(value);
    await expect(withRequiredReadDeadline('stream', run)).resolves.toBe(value);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('rejects a never-settling read at the deadline without retrying', async () => {
    const run = vi.fn(() => new Promise<never>(() => {}));
    const result = withRequiredReadDeadline('stream', run).catch((error) => error);
    await vi.advanceTimersByTimeAsync(REQUIRED_READ_DEADLINE_MS - 1);
    let settled = false;
    void result.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeInstanceOf(WatchReadTimeoutError);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['sync', 'async'])('preserves a %s read error and clears its timer', async (mode) => {
    const error = new Error('database unavailable');
    const run = vi.fn(() => { if (mode === 'sync') throw error; return Promise.reject(error); });
    await expect(withRequiredReadDeadline('stream', run)).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['resolve', 'reject'])('handles a late %s without changing the timeout or starting work', async (mode) => {
    let resolve!: (value: null) => void;
    let reject!: (error: Error) => void;
    const run = vi.fn(() => new Promise<null>((yes, no) => { resolve = yes; reject = no; }));
    const result = withRequiredReadDeadline('external', run).catch((error) => error);
    await vi.advanceTimersByTimeAsync(REQUIRED_READ_DEADLINE_MS);
    const timeout = await result;
    if (mode === 'resolve') resolve(null); else reject(new Error('late database error'));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await result).toBe(timeout);
    expect(timeout).toBeInstanceOf(WatchReadTimeoutError);
    expect(run).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
