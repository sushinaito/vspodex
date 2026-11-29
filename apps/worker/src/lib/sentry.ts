/**
 * Sentry for the worker daemon.
 *
 * The web app and this worker report into the SAME Sentry organization, and
 * the free plan's 5K errors/month is an ORG-level quota — not per project.
 * So every event this file lets through is one the web app cannot use. That
 * single fact drives the whole design: capture is opt-in at the call site,
 * benign-by-design noise is filtered, and a hard per-process cap bounds any
 * storm we failed to anticipate.
 *
 * What counts as noise here is unusual, and worth stating plainly, because a
 * naive install would drown the quota on day one:
 *
 * - The container restarts ~4x/day on Render's free tier. `exited status 1`
 *   is normal operation, not a fault.
 * - `serve` runs a watchdog that deliberately restarts a stalled poll loop.
 *   That restart IS the self-heal working; reporting it reports a success.
 * - SIGTERM aborts every in-flight tick by design, so abort-shaped errors
 *   arrive in bursts on each shutdown.
 *
 * What is genuinely worth an event: the `uncaughtException` and
 * `unhandledRejection` that index.ts deliberately swallows to keep the daemon
 * alive. Those are real faults that currently vanish into console output — the
 * exact blind spot this file exists to close.
 */
import * as Sentry from '@sentry/node';

import { log } from './log';

const DSN = process.env.SENTRY_DSN ?? '';

/** Absent DSN leaves everything inert; the worker must run identically without it. */
export const sentryEnabled = DSN.length > 0;

/**
 * Hard ceiling per process lifetime. Deliberately small: a wedged daemon can
 * emit the same rejection thousands of times before the watchdog cycles it,
 * and the 200th copy teaches nothing the 5th did not. Truncating protects the
 * quota that lets us see the NEXT, different incident.
 */
const MAX_EVENTS_PER_PROCESS = 20;
let sentCount = 0;

/**
 * Benign-by-design failure shapes. Each entry corresponds to a mechanism that
 * is working correctly when it fires — see the file header. Keep this list
 * short and specific; a broad pattern here silently blinds us.
 */
const BENIGN_PATTERNS: readonly RegExp[] = [
  // Watchdog self-heal: serve.ts restarts a stalled poll loop on purpose.
  /watchdog detected a stalled loop/i,
  // Shutdown. SIGTERM aborts in-flight work by design, ~4x/day.
  /\bAbortError\b/,
  /The operation was aborted/i,
  /aborted mid-run/i,
  // Postgres sockets torn down during that same shutdown.
  /CONNECTION_ENDED/,
  /Connection terminated/i,
  /terminating connection due to administrator command/i,
];

function messageOf(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  if (typeof err === 'string') return err;
  if (typeof err === 'object' && err !== null) {
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * True when the error is one of the shapes the worker produces while behaving
 * correctly. Exported so tests can pin the classification — this list is the
 * difference between a useful signal and a spent quota.
 */
export function isBenignWorkerError(err: unknown, context?: string): boolean {
  const haystack = `${context ?? ''} ${messageOf(err)}`;
  return BENIGN_PATTERNS.some((re) => re.test(haystack));
}

/**
 * Initialize Sentry for a worker role. Safe to call when no DSN is set.
 *
 * `role` becomes a tag so `serve` (the long-running daemon) can be told apart
 * from one-shot CLI commands, which fail for entirely different reasons.
 */
export function initSentry(role: string): void {
  if (!sentryEnabled) return;

  Sentry.init({
    dsn: DSN,
    environment: process.env.NODE_ENV ?? 'production',
    release: process.env.RENDER_GIT_COMMIT ?? undefined,
    // Tracing off outright. Spans from a polling daemon are near-worthless
    // (the same loop, forever) and would compete for the shared org quota.
    tracesSampleRate: 0,
    initialScope: { tags: { role } },
    // Sentry's own default integrations auto-capture uncaught exceptions and
    // unhandled rejections. index.ts already handles those deliberately and
    // routes them here through captureWorkerError, so letting the SDK ALSO
    // capture them would double-bill the quota for one fault.
    defaultIntegrations: false,
    integrations: [
      Sentry.inboundFiltersIntegration(),
      Sentry.functionToStringIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.contextLinesIntegration(),
      Sentry.dedupeIntegration(),
    ],
  });
}

/**
 * Report a worker fault, unless it is benign or we have hit the cap.
 *
 * Always logs through the existing structured logger regardless — Sentry is an
 * addition to the log trail, never a replacement for it. Note `log.error`'s
 * signature is (msg, err, fields): passing the error as the third argument
 * yields "[object Object]" and hides the cause.
 *
 * `fingerprint` replaces Sentry's grouping, and it is the only thing here that
 * tells two otherwise identical events apart: the dedupe integration drops an
 * event equal to the previous one, and equal never looks at `fields`.
 */
export function captureWorkerError(
  msg: string,
  err: unknown,
  fields?: Record<string, unknown>,
  fingerprint?: string[],
): void {
  log.error(msg, err, fields);

  if (!sentryEnabled) return;
  if (isBenignWorkerError(err, msg)) return;
  if (sentCount >= MAX_EVENTS_PER_PROCESS) return;
  sentCount += 1;

  Sentry.withScope((scope) => {
    if (fields) scope.setExtras(fields);
    if (fingerprint) scope.setFingerprint(fingerprint);
    scope.setTransactionName(msg);
    // A thrown non-Error (platform adapters throw response-shaped objects here)
    // would otherwise group as one useless "Non-Error exception" bucket.
    if (err instanceof Error) {
      Sentry.captureException(err);
    } else {
      Sentry.captureMessage(`${msg}: ${messageOf(err)}`, 'error');
    }
  });
}

/**
 * Flush before exit. One-shot commands call process.exit(), which would drop
 * queued events on the floor — the transport is asynchronous. Bounded so a
 * dead network cannot wedge shutdown.
 */
export async function flushSentry(timeoutMs = 2_000): Promise<void> {
  if (!sentryEnabled) return;
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    // Never let telemetry teardown change the process's exit path.
  }
}
