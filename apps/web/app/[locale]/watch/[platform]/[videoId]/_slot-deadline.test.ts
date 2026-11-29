import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLOT_DEADLINE_MS, withSlotDeadline } from './_slot-deadline';

describe('withSlotDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resolves the read value on the fast path without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(withSlotDeadline('fast', 'fb', async () => 'value')).resolves.toBe('value');

    expect(warn).not.toHaveBeenCalled();
  });

  it('resolves the fallback when the read outlives the deadline', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const never = new Promise<string>(() => {});

    const p = withSlotDeadline('stuck', 'fb', () => never, 50);
    await vi.advanceTimersByTimeAsync(50);

    await expect(p).resolves.toBe('fb');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stuck'));
  });

  it('resolves the fallback when the read rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = new Error('CONNECT_TIMEOUT');

    await expect(
      withSlotDeadline('broken', 'fb', async () => {
        throw err;
      }),
    ).resolves.toBe('fb');

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('broken'), err);
  });

  it('contains a synchronously-throwing read instead of throwing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      withSlotDeadline('sync', 'fb', () => {
        throw new Error('sync boom');
      }),
    ).resolves.toBe('fb');
  });

  it('leaves the deadline timer cleared after a fast resolve', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await withSlotDeadline('fast', 'fb', async () => 'value');
    await vi.advanceTimersByTimeAsync(SLOT_DEADLINE_MS + 1);

    expect(warn).not.toHaveBeenCalled();
  });
});
