import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../db', () => ({ db: () => ({ execute: mocks.execute }) }));
vi.mock('../log', () => ({ log: { info: vi.fn(), error: vi.fn() } }));
import { RosterCache } from './roster-cache';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-05T00:00:00Z'));
  mocks.execute.mockReset();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const row = { channel_id: 'roster-id', platform_channel_id: 'youtube-id' };

describe('roster refresh recovery', () => {
  it('coalesces direct callers with an already-running refresh', async () => {
    let done!: (rows: typeof row[]) => void;
    mocks.execute.mockReturnValue(new Promise<typeof row[]>((resolve) => { done = resolve; }));
    const cache = new RosterCache();
    const first = cache.refresh();
    const second = cache.refresh();
    expect(first).toBe(second);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    done([row]);
    await first;
    expect(cache.lookup('youtube-id')).toBe('roster-id');
  });

  it('retains the last good roster and bounds failed refreshes independently of message rate', async () => {
    mocks.execute.mockResolvedValueOnce([row]).mockRejectedValue(new Error('database down'));
    const cache = new RosterCache();
    await cache.refresh();
    await vi.advanceTimersByTimeAsync(300_001);
    expect(cache.lookup('youtube-id')).toBe('roster-id');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10_000; i += 1) cache.lookup('unknown');
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300_000);
    cache.lookup('youtube-id');
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    cache.lookup('youtube-id');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.execute).toHaveBeenCalledTimes(3);
    expect(cache.size()).toBe(1);
  });

  it('recovers after the cooldown and atomically replaces the roster', async () => {
    mocks.execute.mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce([row]);
    const cache = new RosterCache(1_000);
    await expect(cache.refresh()).rejects.toThrow('temporary');
    expect(cache.lookup('youtube-id')).toBeNull();
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_001);
    cache.lookup('youtube-id');
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.lookup('youtube-id')).toBe('roster-id');
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });
});
