import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPollMonitor, createPollWatchdog } from './poll-monitor';

describe('poll monitor', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('turns unhealthy when an in-flight poll tick stops making progress', () => {
    let nowMs = 1_000;
    const monitor = createPollMonitor({
      now: () => nowMs,
      startupGraceMs: 30_000,
      staleAfterMs: 120_000,
    });

    monitor.tickStarted();
    monitor.phaseChanged('poll-batch');

    nowMs += 120_001;
    expect(monitor.snapshot()).toMatchObject({
      ok: false,
      status: 'stalled',
      phase: 'poll-batch',
      reason: 'tick_stalled',
      tickAgeMs: 120_001,
    });
  });

  it('does not let repeated failed ticks masquerade as a healthy loop', () => {
    let nowMs = 1_000;
    const monitor = createPollMonitor({
      now: () => nowMs,
      startupGraceMs: 30_000,
      staleAfterMs: 120_000,
    });

    monitor.tickStarted();
    monitor.tickFinished(true);
    nowMs += 60_000;
    monitor.tickStarted();
    monitor.tickFinished(false);
    nowMs += 60_001;

    expect(monitor.snapshot()).toMatchObject({
      ok: false,
      status: 'stalled',
      reason: 'successful_tick_stale',
      consecutiveFailures: 1,
    });
  });

  it('reports consecutive_failures once the failure streak crosses the threshold', () => {
    let nowMs = 1_000;
    const monitor = createPollMonitor({
      now: () => nowMs,
      startupGraceMs: 30_000,
      staleAfterMs: 120_000,
    });

    monitor.tickStarted();
    monitor.tickFinished(true);
    for (let i = 0; i < 3; i++) {
      nowMs += 5_000;
      monitor.tickStarted();
      monitor.tickFinished(false);
    }

    // Only ~15s since the last success — nowhere near the 120s stale window,
    // so age-based staleness can't explain the failure; the streak does.
    expect(monitor.snapshot()).toMatchObject({
      ok: false,
      reason: 'consecutive_failures',
      consecutiveFailures: 3,
    });
  });

  it('fires the watchdog once when the monitor becomes unhealthy', async () => {
    vi.useFakeTimers();
    const onStalled = vi.fn();
    const monitor = createPollMonitor({
      now: () => Date.now(),
      startupGraceMs: 30_000,
      staleAfterMs: 120_000,
    });
    monitor.tickStarted();
    monitor.phaseChanged('drain-websub');

    const stop = createPollWatchdog({
      monitor,
      checkIntervalMs: 10_000,
      onStalled,
    });

    await vi.advanceTimersByTimeAsync(130_000);
    expect(onStalled).toHaveBeenCalledTimes(1);
    expect(onStalled).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        phase: 'drain-websub',
        reason: 'tick_stalled',
      }),
    );

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onStalled).toHaveBeenCalledTimes(1);
    stop();
  });

  describe('database-wide stalls', () => {
    function stalledLoop() {
      vi.useFakeTimers();
      const monitor = createPollMonitor({ now: () => Date.now(), startupGraceMs: 30_000, staleAfterMs: 120_000 });
      monitor.tickStarted();
      monitor.phaseChanged('poll-batch');
      return monitor;
    }
    function watch(monitor: ReturnType<typeof createPollMonitor>, databaseReachable: () => Promise<boolean>) {
      const onStalled = vi.fn();
      const onDeferralChange = vi.fn();
      const stop = createPollWatchdog({
        monitor, checkIntervalMs: 15_000, onStalled, onDeferralChange, databaseReachable,
        probeIntervalMs: 60_000, maxDeferralMs: 30 * 60_000,
      });
      return { onStalled, onDeferralChange, stop };
    }

    it('defers while the database does not answer, probing once a minute, then escalates at the cap', async () => {
      const probe = vi.fn(async () => false);
      const { onStalled, onDeferralChange, stop } = watch(stalledLoop(), probe);
      await vi.advanceTimersByTimeAsync(135_000); // First unhealthy check.
      expect(onStalled).not.toHaveBeenCalled();
      expect(onDeferralChange).toHaveBeenCalledWith(true, expect.objectContaining({ reason: 'tick_stalled' }));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(probe.mock.calls.length).toBeGreaterThanOrEqual(10);
      expect(probe.mock.calls.length).toBeLessThanOrEqual(11);
      expect(onStalled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(onStalled).toHaveBeenCalledOnce();
      expect(onDeferralChange).toHaveBeenLastCalledWith(false, expect.anything());
      stop();
    });

    it('restarts at once when the database answers a fresh connection', async () => {
      const { onStalled, onDeferralChange, stop } = watch(stalledLoop(), async () => true);
      await vi.advanceTimersByTimeAsync(135_000);
      expect(onStalled).toHaveBeenCalledOnce();
      expect(onDeferralChange).not.toHaveBeenCalled();
      stop();
    });

    it('treats a broken probe as reachable so the watchdog still restarts', async () => {
      const { onStalled, stop } = watch(stalledLoop(), async () => { throw new Error('probe bug'); });
      await vi.advanceTimersByTimeAsync(135_000);
      expect(onStalled).toHaveBeenCalledOnce();
      stop();
    });

    it('ends the deferral when the loop recovers and restarts the cap on the next stall', async () => {
      const monitor = stalledLoop();
      const reachable = { value: false };
      const { onStalled, onDeferralChange, stop } = watch(monitor, async () => reachable.value);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      monitor.tickFinished(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onDeferralChange).toHaveBeenLastCalledWith(false, expect.objectContaining({ ok: true }));
      monitor.tickStarted();
      // A fresh stall gets a fresh 30-minute allowance, not the 20 already used.
      await vi.advanceTimersByTimeAsync(135_000 + 25 * 60_000);
      expect(onStalled).not.toHaveBeenCalled();
      // Once the database answers again, a still-stuck loop is restarted.
      reachable.value = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onStalled).toHaveBeenCalledOnce();
      stop();
    });

    it('keeps one probe per minute across a recovery and quick re-failure', async () => {
      vi.useFakeTimers();
      let ok = false;
      const snapshot = () => ({ ok, status: ok ? 'idle' : 'stalled', reason: ok ? null : 'consecutive_failures' });
      const monitor = { snapshot } as unknown as ReturnType<typeof createPollMonitor>;
      const probe = vi.fn(async () => false);
      const { onStalled, onDeferralChange, stop } = watch(monitor, probe);
      await vi.advanceTimersByTimeAsync(15_000); // Probe 1 at 15 s: database unreachable.
      expect(probe).toHaveBeenCalledTimes(1);
      ok = true;
      await vi.advanceTimersByTimeAsync(15_000); // 30 s: recovered.
      expect(onDeferralChange).toHaveBeenLastCalledWith(false, expect.anything());
      ok = false;
      await vi.advanceTimersByTimeAsync(15_000); // 45 s: failing again.
      expect(probe).toHaveBeenCalledTimes(1);    // The 15 s verdict is reused.
      expect(onDeferralChange).toHaveBeenLastCalledWith(true, expect.anything());
      await vi.advanceTimersByTimeAsync(30_000); // 75 s: the next minute admits a probe.
      expect(probe).toHaveBeenCalledTimes(2);
      expect(onStalled).not.toHaveBeenCalled();
      stop();
    });

    // Oct 15-21: on D1 the probe rides the same bridge as the failing ticks, so
    // one that got through during an outage restarted the process into it.
    describe('a failure streak caused by D1', () => {
      function idleLoop() {
        vi.useFakeTimers();
        const monitor = createPollMonitor({ now: () => Date.now(), startupGraceMs: 30_000, staleAfterMs: 120_000 });
        monitor.tickStarted();
        monitor.tickFinished(true);
        return monitor;
      }
      const failedTicks = (monitor: ReturnType<typeof createPollMonitor>, ...causes: Array<'database' | 'local' | undefined>) => {
        for (const cause of causes) {
          monitor.tickStarted();
          monitor.tickFinished(false, cause);
        }
      };

      it('defers without probing, while the probe would have answered', async () => {
        const monitor = idleLoop();
        const probe = vi.fn(async () => true);
        const { onStalled, onDeferralChange, stop } = watch(monitor, probe);
        failedTicks(monitor, 'database', 'database', 'database');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(onStalled).not.toHaveBeenCalled();
        expect(onDeferralChange).toHaveBeenCalledWith(true, expect.objectContaining({ reason: 'consecutive_failures', failureCause: 'database' }));
        expect(probe).not.toHaveBeenCalled();
        stop();
      });

      it('ends the deferral with no restart once a tick succeeds', async () => {
        const monitor = idleLoop();
        const { onStalled, onDeferralChange, stop } = watch(monitor, async () => true);
        failedTicks(monitor, 'database', 'database', 'database');
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        monitor.tickStarted();
        monitor.tickFinished(true);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(onDeferralChange).toHaveBeenLastCalledWith(false, expect.objectContaining({ ok: true, failureCause: null }));
        expect(onStalled).not.toHaveBeenCalled();
        stop();
      });

      it('still restarts at the 30-minute cap', async () => {
        const monitor = idleLoop();
        const probe = vi.fn(async () => true);
        const { onStalled, onDeferralChange, stop } = watch(monitor, probe);
        failedTicks(monitor, 'database', 'database', 'database');
        await vi.advanceTimersByTimeAsync(29 * 60_000);
        expect(onStalled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        expect(onStalled).toHaveBeenCalledOnce();
        expect(onDeferralChange).toHaveBeenLastCalledWith(false, expect.anything());
        expect(probe).not.toHaveBeenCalled();
        stop();
      });

      it.each([
        ['a local failure in the streak', ['database', 'local', 'database']],
        ['a local failure first', ['local', 'database', 'database']],
        ['failures with no cause', [undefined, undefined, undefined]],
        ['a local failure that follows', ['database', 'database', 'database', 'local']],
      ] as const)('probes and restarts at once with %s', async (_label, causes) => {
        const monitor = idleLoop();
        const probe = vi.fn(async () => true);
        const { onStalled, onDeferralChange, stop } = watch(monitor, probe);
        failedTicks(monitor, ...causes);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(probe).toHaveBeenCalledOnce();
        expect(onStalled).toHaveBeenCalledOnce();
        expect(onDeferralChange).not.toHaveBeenCalled();
        stop();
      });

      it('goes back to the probe when a local failure joins a streak already deferred', async () => {
        const monitor = idleLoop();
        const probe = vi.fn(async () => true);
        const { onStalled, onDeferralChange, stop } = watch(monitor, probe);
        failedTicks(monitor, 'database', 'database', 'database');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(onDeferralChange).toHaveBeenLastCalledWith(true, expect.objectContaining({ failureCause: 'database' }));
        failedTicks(monitor, 'local');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(probe).toHaveBeenCalledOnce();
        expect(onStalled).toHaveBeenCalledOnce();
        expect(onDeferralChange).toHaveBeenLastCalledWith(false, expect.objectContaining({ failureCause: 'local' }));
        stop();
      });

      it.each([
        ['answers', () => Promise.resolve(true)],
        ['rejects', () => Promise.reject(new Error('probe bug'))],
      ])('defers when a probe already in flight %s after the streak turned D1-side', async (_label, outcome) => {
        const monitor = idleLoop();
        let settle!: () => void;
        const probe = vi.fn(() => new Promise<boolean>((resolve, reject) => {
          settle = () => { outcome().then(resolve, reject); };
        }));
        const { onStalled, onDeferralChange, stop } = watch(monitor, probe);
        failedTicks(monitor, 'database', 'database');
        monitor.tickStarted();
        await vi.advanceTimersByTimeAsync(135_000); // The wedged tick starts the probe.
        expect(probe).toHaveBeenCalledOnce();
        monitor.tickFinished(false, 'database'); // It then fails while the probe is out.
        settle();
        await vi.advanceTimersByTimeAsync(0);
        expect(onStalled).not.toHaveBeenCalled();
        expect(onDeferralChange).toHaveBeenLastCalledWith(true, expect.objectContaining({ reason: 'consecutive_failures', failureCause: 'database' }));
        stop();
      });

      it('leaves a wedged tick to probe-then-escalate, whatever the streak behind it', async () => {
        const monitor = idleLoop();
        const probe = vi.fn(async () => true);
        const { onStalled, stop } = watch(monitor, probe);
        failedTicks(monitor, 'database', 'database', 'database');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(probe).not.toHaveBeenCalled();
        monitor.tickStarted();
        await vi.advanceTimersByTimeAsync(135_000);
        expect(probe).toHaveBeenCalledOnce();
        expect(onStalled).toHaveBeenCalledWith(expect.objectContaining({ reason: 'tick_stalled' }));
        stop();
      });

      it('reports the cause of the current streak only', () => {
        const monitor = idleLoop();
        expect(monitor.snapshot().failureCause).toBeNull();
        failedTicks(monitor, 'database');
        expect(monitor.snapshot().failureCause).toBe('database');
        failedTicks(monitor, 'local', 'database');
        expect(monitor.snapshot().failureCause).toBe('local');
        monitor.tickStarted();
        monitor.tickFinished(true);
        expect(monitor.snapshot().failureCause).toBeNull();
        failedTicks(monitor, 'database');
        expect(monitor.snapshot().failureCause).toBe('database');
      });
    });

    it.each([
      ['resolves reachable', () => Promise.resolve(true)],
      ['rejects', () => Promise.reject(new Error('probe bug'))],
    ])('never escalates after stop() when an in-flight probe %s', async (_label, outcome) => {
      let settle!: () => void;
      const probe = vi.fn(() => new Promise<boolean>((resolve, reject) => {
        settle = () => { outcome().then(resolve, reject); };
      }));
      const { onStalled, stop } = watch(stalledLoop(), probe);
      await vi.advanceTimersByTimeAsync(135_000);
      expect(probe).toHaveBeenCalledOnce();
      stop(); // Shutdown begins while the probe is still in flight.
      settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onStalled).not.toHaveBeenCalled();
    });
  });
});
