/**
 * Sentry heartbeat for the core poll loop.
 *
 * Nothing else alerts when the worker stops polling: UptimeRobot is retired
 * and the operator's launchd ping only logs `/health`. A heartbeat detects the
 * failure that error reporting structurally cannot — silence. While the loop
 * and its provider/data readiness are healthy (and at least one tick has
 * succeeded in this process) the daemon checks in; a stalled loop, a
 * database-wide stall the watchdog is deferring, a crashed or sleeping process
 * all simply stop checking in. With a 5-minute interval, a 5-minute margin and
 * two consecutive misses required, Sentry nominally opens an issue about 15
 * minutes after the last accepted check-in (its miss processing can add a few
 * minutes). Restarts (~4×/day, deploys) and the watchdog's own self-heal
 * normally resume before the second miss, so they normally do not page anyone.
 * Readiness that takes longer than that to recover by design must not feed
 * this gate: the caller passes YouTube status `alertable`, not `degraded`.
 * Chat quarantines are deliberately not part of this gate: they say nothing
 * about the poll loop, and /monitor and Sentry events report them
 * (docs/runbook-d1-chat-quarantine.md).
 *
 * Sentry's free plan includes exactly ONE cron monitor. `SENTRY_CRON_MONITOR_JOB`
 * already selects which daily job emits check-ins (durable-schedule.ts); the poll
 * loop is now the emitter by default — when that variable is unset or
 * `poll-loop` — since a silent poll loop is the most consequential failure here.
 * The selector only chooses the EMITTER: switching it does not free the old
 * monitor in Sentry, which keeps the slot (and reports misses) until it is
 * deactivated or deleted there, and a disabled monitor drops check-ins until it
 * is activated again (the config sent with each check-in does not reactivate
 * it). See "Worker alerting" in docs/runbook-render.md for commissioning and
 * the handoff. The first accepted check-in creates the monitor; until one
 * arrives, Sentry cannot notice silence.
 *
 * Check-ins are not error events and do not count against the error quota;
 * cron monitors are billed per monitor.
 */
import * as Sentry from '@sentry/node';

import { log } from './log';
import { sentryEnabled } from './sentry';

export const POLL_HEARTBEAT_MONITOR = 'poll-loop';
export const POLL_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
/** How often health is sampled; the first check-in follows the first good tick. */
export const POLL_HEARTBEAT_SAMPLE_MS = 30_000;

export const POLL_HEARTBEAT_MONITOR_CONFIG = {
  schedule: { type: 'interval', value: 5, unit: 'minute' },
  // Minutes. A restart or deploy (~30 s to ~3 min, then the first tick)
  // normally fits.
  checkinMargin: 5,
  maxRuntime: 1,
  // Two consecutive missed windows before an issue: one missed window is a slow
  // restart; two are an outage.
  failureIssueThreshold: 2,
  recoveryThreshold: 1,
  timezone: 'UTC',
} satisfies Parameters<typeof Sentry.captureCheckIn>[1];

/** The single free cron monitor goes to the poll loop unless a daily job claims it. */
export function pollHeartbeatSelected(env: NodeJS.ProcessEnv = process.env): boolean {
  const monitored = env.SENTRY_CRON_MONITOR_JOB?.trim() ?? '';
  return monitored === '' || monitored === POLL_HEARTBEAT_MONITOR;
}

interface PollHealth {
  ok: boolean;
  dataReady: boolean;
  statusReady: boolean;
  lastSuccessfulTickAtMs: number | null;
}

interface PollHeartbeatOptions {
  snapshot: () => PollHealth;
  signal: AbortSignal;
  enabled?: boolean;
  checkIn?: (checkIn: { monitorSlug: string; status: 'ok' }, config: typeof POLL_HEARTBEAT_MONITOR_CONFIG) => unknown;
  /** Monotonic milliseconds; the wall clock can jump backwards. */
  now?: () => number;
  sampleMs?: number;
  intervalMs?: number;
}

/** Start sampling poll health; returns a stop function. Never throws. */
export function startPollHeartbeat(options: PollHeartbeatOptions): () => void {
  const enabled = options.enabled ?? (sentryEnabled && pollHeartbeatSelected());
  if (!enabled || options.signal.aborted) return () => {};
  const checkIn = options.checkIn ?? ((c, config) => Sentry.captureCheckIn(c, config));
  const now = options.now ?? (() => performance.now());
  const intervalMs = options.intervalMs ?? POLL_HEARTBEAT_INTERVAL_MS;
  let lastCheckInMs: number | null = null;

  const sample = () => {
    if (options.signal.aborted) return;
    try {
      const health = options.snapshot();
      if (!health.ok || !health.dataReady || !health.statusReady || health.lastSuccessfulTickAtMs == null) return;
      const at = now();
      if (lastCheckInMs != null && at - lastCheckInMs < intervalMs) return;
      checkIn({ monitorSlug: POLL_HEARTBEAT_MONITOR, status: 'ok' }, POLL_HEARTBEAT_MONITOR_CONFIG);
      // Once per process. This records a submission, not delivery: confirm
      // accepted check-ins on the monitor in Sentry.
      if (lastCheckInMs == null) log.info('poll heartbeat: first Sentry check-in submitted', { monitor: POLL_HEARTBEAT_MONITOR });
      lastCheckInMs = at;
    } catch {
      // A heartbeat that cannot be sent is a missed check-in; Sentry's absence
      // detection is the alert. Never let it disturb the daemon.
    }
  };

  const timer = setInterval(sample, options.sampleMs ?? POLL_HEARTBEAT_SAMPLE_MS);
  timer.unref?.();
  const stop = () => {
    clearInterval(timer);
    options.signal.removeEventListener('abort', stop);
  };
  options.signal.addEventListener('abort', stop, { once: true });
  return stop;
}
