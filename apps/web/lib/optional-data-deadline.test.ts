import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPTIONAL_DATA_DEADLINE_MS, withOptionalDataDeadline } from './optional-data-deadline';

describe('withOptionalDataDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns a healthy result and clears its timer', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      withOptionalDataDeadline('fast', [] as string[], async () => ['event']),
    ).resolves.toEqual(['event']);
    await vi.advanceTimersByTimeAsync(OPTIONAL_DATA_DEADLINE_MS + 1);

    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back when the read outlives the deadline', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const never = new Promise<string[]>(() => {});

    const result = withOptionalDataDeadline('stuck', [] as string[], () => never, 50);
    await vi.advanceTimersByTimeAsync(50);

    await expect(result).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stuck'));
  });

  it('contains rejected and synchronously thrown reads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      withOptionalDataDeadline('rejected', 'fallback', async () => {
        throw new Error('CONNECT_TIMEOUT');
      }),
    ).resolves.toBe('fallback');
    await expect(
      withOptionalDataDeadline('sync', 'fallback', () => {
        throw new Error('sync failure');
      }),
    ).resolves.toBe('fallback');
  });
});
