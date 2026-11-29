type PollPhase =
  | 'starting'
  | 'drain-websub'
  | 'poll-batch'
  | 'classify-dispatch'
  | 'sleep';

type PollFailureCause = 'database' | 'local';

export interface PollLoopObserver {
  tickStarted(): void;
  phaseChanged(phase: PollPhase): void;
  /** `cause` is 'database' for a D1-side failure; with none, a failure counts as local. */
  tickFinished(success: boolean, cause?: PollFailureCause): void;
}

interface PollHealthSnapshot {
  ok: boolean;
  status: 'starting' | 'running' | 'idle' | 'stalled';
  phase: PollPhase;
  reason:
    | 'tick_stalled'
    | 'successful_tick_stale'
    | 'no_successful_tick'
    | 'consecutive_failures'
    | null;
  startedAtMs: number;
  tickStartedAtMs: number | null;
  lastTickCompletedAtMs: number | null;
  lastSuccessfulTickAtMs: number | null;
  tickAgeMs: number | null;
  successfulTickAgeMs: number | null;
  staleAfterMs: number;
  consecutiveFailures: number;
  /** The current streak: 'database' only if every failure in it was. Null with no streak. */
  failureCause: PollFailureCause | null;
}

interface PollMonitorOptions {
  now?: () => number;
  startupGraceMs: number;
  staleAfterMs: number;
  /** Failure streak (inclusive) at which the loop is reported unhealthy. */
  maxConsecutiveFailures?: number;
}

interface PollMonitor extends PollLoopObserver {
  snapshot(): PollHealthSnapshot;
}

/**
 * Process-local proof that the core poll loop is still completing work.
 *
 * This deliberately does not read channel_platform_link.last_polled_at:
 * WebSub callbacks can update that table from Vercel while this Render
 * process is wedged, making a database MAX(timestamp) health check green.
 */
export function createPollMonitor(options: PollMonitorOptions): PollMonitor {
  const now = options.now ?? Date.now;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
  const startedAtMs = now();
  let phase: PollPhase = 'starting';
  let tickStartedAtMs: number | null = null;
  let lastTickCompletedAtMs: number | null = null;
  let lastSuccessfulTickAtMs: number | null = null;
  let consecutiveFailures = 0;
  let streakCause: PollFailureCause = 'local';

  return {
    tickStarted() {
      tickStartedAtMs = now();
      phase = 'drain-websub';
    },

    phaseChanged(nextPhase) {
      phase = nextPhase;
    },

    tickFinished(success, cause) {
      const completedAtMs = now();
      tickStartedAtMs = null;
      lastTickCompletedAtMs = completedAtMs;
      phase = 'sleep';
      if (success) {
        lastSuccessfulTickAtMs = completedAtMs;
        consecutiveFailures = 0;
        streakCause = 'local';
      } else {
        // One local failure makes the whole streak local.
        streakCause = cause === 'database' && (consecutiveFailures === 0 || streakCause === 'database') ? 'database' : 'local';
        consecutiveFailures += 1;
      }
    },

    snapshot() {
      const currentTimeMs = now();
      const tickAgeMs =
        tickStartedAtMs == null ? null : Math.max(0, currentTimeMs - tickStartedAtMs);
      const successfulTickAgeMs =
        lastSuccessfulTickAtMs == null
          ? null
          : Math.max(0, currentTimeMs - lastSuccessfulTickAtMs);
      const failuresExceeded = consecutiveFailures >= maxConsecutiveFailures;

      // Fields shared by every branch; each branch only decides ok/status/reason.
      const base = {
        phase,
        startedAtMs,
        tickStartedAtMs,
        lastTickCompletedAtMs,
        lastSuccessfulTickAtMs,
        tickAgeMs,
        successfulTickAgeMs,
        staleAfterMs: options.staleAfterMs,
        consecutiveFailures,
        failureCause: consecutiveFailures === 0 ? null : streakCause,
      };

      if (tickAgeMs != null) {
        // A wedged in-flight tick is the most specific signal, so it keeps
        // precedence; otherwise a failure streak makes the loop unhealthy even
        // though the current tick is still progressing.
        if (tickAgeMs > options.staleAfterMs) {
          return { ...base, ok: false, status: 'stalled', reason: 'tick_stalled' };
        }
        if (failuresExceeded) {
          return { ...base, ok: false, status: 'running', reason: 'consecutive_failures' };
        }
        return { ...base, ok: true, status: 'running', reason: null };
      }

      if (successfulTickAgeMs != null) {
        // A failure streak is more actionable than age-based staleness, so
        // check it first.
        if (failuresExceeded) {
          return { ...base, ok: false, status: 'idle', reason: 'consecutive_failures' };
        }
        const stale = successfulTickAgeMs > options.staleAfterMs;
        return {
          ...base,
          ok: !stale,
          status: stale ? 'stalled' : 'idle',
          reason: stale ? 'successful_tick_stale' : null,
        };
      }

      // No tick has ever succeeded: a failure streak here means the loop has
      // been failing from the start, which beats the age-based startup grace.
      if (failuresExceeded) {
        return { ...base, ok: false, status: 'starting', reason: 'consecutive_failures' };
      }
      const startupAgeMs = Math.max(0, currentTimeMs - startedAtMs);
      const startupExpired = startupAgeMs > options.startupGraceMs;
      return {
        ...base,
        ok: !startupExpired,
        status: startupExpired ? 'stalled' : 'starting',
        reason: startupExpired ? 'no_successful_tick' : null,
      };
    },
  };
}

interface PollWatchdogOptions {
  monitor: PollMonitor;
  checkIntervalMs: number;
  onStalled(snapshot: PollHealthSnapshot): void;
  /**
   * Optional independent check, on a fresh connection, of whether the database
   * answers at all. When it does not, the stall is database-wide and a restart
   * cannot help, so escalation is deferred (bounded by maxDeferralMs). It must
   * resolve on its own deadline; a rejection counts as reachable, so it
   * escalates unless the streak is D1-side.
   */
  databaseReachable?: () => Promise<boolean>;
  /** Minimum gap between probes while deferring. */
  probeIntervalMs?: number;
  /** Escalate anyway once the loop has been unhealthy this long. */
  maxDeferralMs?: number;
  /** Deferral started (true) or ended (false). */
  onDeferralChange?(deferring: boolean, snapshot: PollHealthSnapshot): void;
  now?: () => number;
}

export const WATCHDOG_PROBE_INTERVAL_MS = 60_000;
export const WATCHDOG_MAX_DEFERRAL_MS = 30 * 60_000;

/**
 * Escalates an unhealthy monitor exactly once. In production the callback
 * terminates the process so Render can replace a wedged Node/DB session.
 * With `databaseReachable`, a stall whose database does not answer a fresh
 * connection is deferred instead: a replacement process would meet the same
 * database, and every restart adds reconnects and chat resubscriptions.
 *
 * A failure streak on the D1 side defers without probing. The probe rides the
 * same bridge as the failing ticks, so one that gets through mid-outage says
 * nothing about the cause, and that holds for a probe already out when the
 * streak turns D1-side. Local failures and wedged ticks still probe, and
 * maxDeferralMs bounds every deferral.
 */
export function createPollWatchdog(options: PollWatchdogOptions): () => void {
  const now = options.now ?? Date.now;
  const probeIntervalMs = options.probeIntervalMs ?? WATCHDOG_PROBE_INTERVAL_MS;
  const maxDeferralMs = options.maxDeferralMs ?? WATCHDOG_MAX_DEFERRAL_MS;
  let stopped = false;
  let triggered = false;
  let probing = false;
  let deferring = false;
  let unhealthySinceMs: number | null = null;
  let lastProbeAtMs = -Infinity;
  /** The latest probe's verdict, reused while another probe is not yet admitted. */
  let lastReachable: boolean | null = null;

  const databaseSideStreak = (snapshot: PollHealthSnapshot) =>
    snapshot.reason === 'consecutive_failures' && snapshot.failureCause === 'database';
  const setDeferring = (next: boolean, snapshot: PollHealthSnapshot) => {
    if (deferring === next) return;
    deferring = next;
    options.onDeferralChange?.(next, snapshot);
  };
  const escalate = (snapshot: PollHealthSnapshot) => {
    triggered = true;
    setDeferring(false, snapshot);
    options.onStalled(snapshot);
  };

  const handle = setInterval(() => {
    if (stopped || triggered || probing) return;
    const snapshot = options.monitor.snapshot();
    if (snapshot.ok) {
      unhealthySinceMs = null;
      setDeferring(false, snapshot);
      return;
    }
    const currentMs = now();
    unhealthySinceMs ??= currentMs;
    if (currentMs - unhealthySinceMs >= maxDeferralMs) {
      escalate(snapshot);
      return;
    }
    if (databaseSideStreak(snapshot)) {
      setDeferring(true, snapshot);
      return;
    }
    const probe = options.databaseReachable;
    if (!probe) {
      escalate(snapshot);
      return;
    }
    // Connection admission is independent of the deferral state: a recovery
    // followed by a quick re-failure reuses the latest verdict, not a new dial.
    if (currentMs - lastProbeAtMs < probeIntervalMs) {
      if (lastReachable === false) setDeferring(true, snapshot);
      else if (lastReachable === true) escalate(snapshot);
      return;
    }
    probing = true;
    lastProbeAtMs = currentMs;
    const settle = (reachable: boolean) => {
      probing = false;
      lastReachable = reachable;
      // A stopped watchdog (shutdown in progress) must never escalate late.
      if (stopped || triggered) return;
      const latest = options.monitor.snapshot();
      if (latest.ok) {
        unhealthySinceMs = null;
        setDeferring(false, latest);
      } else if (reachable && !databaseSideStreak(latest)) {
        // The database answers a fresh connection: the problem is local.
        escalate(latest);
      } else {
        setDeferring(true, latest);
      }
    };
    // A broken probe must not disable the watchdog: treat it as reachable.
    probe().then(settle, () => settle(true));
  }, options.checkIntervalMs);
  handle.unref?.();
  return () => {
    stopped = true;
    clearInterval(handle);
  };
}
