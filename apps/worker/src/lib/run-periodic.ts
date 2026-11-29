/**
 * One shape for every daemon timer: first run after a delay, then repeat —
 * guarded by the shutdown signal, never overlapping itself, never fatal.
 *
 * serve.ts used to hand-roll this as ~six copies of "setInterval + abort
 * check + fire-and-forget catch + clear on shutdown", each with its own
 * bespoke first-run offset and two of them with ad-hoc overlap guards. The
 * mechanics live here now; call sites keep only their cadence and their job.
 */
import { log } from './log';
import { withD1Label } from './d1-transport-meter';

interface RunPeriodicOptions {
  /** Log label for error lines, e.g. 'clip sweep'. */
  label: string;
  intervalMs: number;
  /** Delay before the FIRST run. Later runs are `intervalMs` after the previous run COMPLETES. Default 0. */
  firstRunDelayMs?: number;
  /** Checked at every tick; a false value skips the tick (the schedule keeps running). */
  enabled?: () => boolean;
  /** Shutdown signal — every tick is skipped once it aborts. */
  signal?: AbortSignal;
}

/**
 * Run `fn` firstRunDelayMs from now, then repeatedly intervalMs after each
 * COMPLETION. Overlap is impossible by construction rather than by a guard:
 * exactly one timer is ever pending, and the next one is armed only after the
 * previous run settles, so a slow run delays its successor instead of running
 * alongside it. A run whose signal has aborted or whose `enabled` returns
 * false is skipped without disturbing the schedule. Errors are logged and
 * swallowed. Invalid timer delays throw before scheduling any work.
 *
 * Returns a stop() that cancels the pending schedule — idempotent, and also
 * invoked automatically once the signal aborts.
 */
export function runPeriodic(
  fn: () => Promise<unknown>,
  opts: RunPeriodicOptions,
): () => void {
  const { label, intervalMs, firstRunDelayMs = 0, enabled, signal } = opts;
  // Node coerces NaN, negative and overflowing delays to 1ms. Reject bad
  // configuration instead of silently turning a quota-bound job into a loop.
  const maxDelayMs = 2_147_483_647;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > maxDelayMs) {
    throw new RangeError(`run-periodic: ${label} intervalMs must be an integer in 1..${maxDelayMs}`);
  }
  if (!Number.isInteger(firstRunDelayMs) || firstRunDelayMs < 0 || firstRunDelayMs > maxDelayMs) {
    throw new RangeError(`run-periodic: ${label} firstRunDelayMs must be an integer in 0..${maxDelayMs}`);
  }
  const aborted = () => signal?.aborted ?? false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (delayMs: number) => {
    timer = setTimeout(() => {
      void tick();
    }, delayMs);
  };

  const tick = async () => {
    if (stopped || aborted()) return;
    try {
      // The label names this producer's D1 requests (native mode only).
      if (!enabled || enabled()) await withD1Label(label, fn);
    } catch (err) {
      // A failed run is one lost cycle, not a dead daemon.
      log.error(`run-periodic: ${label} failed`, err);
    } finally {
      if (!stopped && !aborted()) schedule(intervalMs);
    }
  };

  const stop = () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  };

  // An already-aborted signal will not emit again. Do not arm a timer that
  // would keep shutdown waiting for the first-run delay to expire.
  if (!aborted()) {
    signal?.addEventListener('abort', stop, { once: true });
    schedule(firstRunDelayMs);
  }

  return stop;
}
