import { describe, expect, it, vi, afterEach } from 'vitest';
import { createPollDataMonitor } from './poll-data-monitor';
import { createPollMonitor, createPollWatchdog } from './poll-monitor';
afterEach(() => vi.useRealTimers());

describe('data readiness without restart loops', () => {
  it('keeps a failing link visible despite successful peers and separates quota/locked outcomes', () => {
    const monitor = createPollDataMonitor();
    for (let n = 0; n < 3; n++) {
      monitor.record('youtube', 'broken', 'adapter_failed', 10);
      monitor.record('youtube', 'healthy', 'success', 10);
      monitor.record('twitch', 'healthy', 'success', 10);
    }
    expect(monitor.snapshot(10).ready).toBe(false);
    expect(monitor.snapshot(10).platforms[0]!.failedLinks).toBe(1);
    monitor.record('youtube', 'broken', 'locked', 10);
    expect(monitor.snapshot(10).ready).toBe(false);
    monitor.record('youtube', 'broken', 'success', 10);
    monitor.record('youtube', 'throttled', 'quota_deferred', 10);
    expect(monitor.snapshot(10).ready).toBe(true);
    expect(monitor.snapshot(10).platforms[0]!.quotaDeferredLinks).toBe(1);
  });
  it('a provider outage does not trip the liveness watchdog, but a wedged tick does', async () => {
    vi.useFakeTimers();
    const data = createPollDataMonitor();
    const loop = createPollMonitor({
      startupGraceMs: 1000,
      staleAfterMs: 1000,
    });
    const onStalled = vi.fn();
    const stop = createPollWatchdog({
      monitor: loop,
      checkIntervalMs: 100,
      onStalled,
    });
    for (let n = 0; n < 3; n++) {
      loop.tickStarted();
      data.record('youtube', 'bad', 'write_failed');
      loop.tickFinished(true);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(data.snapshot().ready).toBe(false);
    expect(loop.snapshot().ok).toBe(true);
    expect(onStalled).not.toHaveBeenCalled();
    loop.tickStarted();
    await vi.advanceTimersByTimeAsync(1200);
    expect(onStalled).toHaveBeenCalledTimes(1);
    stop();
  });
});
