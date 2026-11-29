import { withQueryDeadline, QueryDeadlineError } from '@tsukimi/db';

/**
 * Deadline + failure containment for every DB read on the watch page.
 *
 * One contract, two failure modes absorbed: the returned promise ALWAYS
 * resolves, and it resolves within `deadlineMs`.
 *
 * - Timeout → resolve `fallback`. During a Supavisor stall a read can
 *   neither resolve nor reject: a query queued behind the lambda's
 *   5-socket pool waits with no acquire timeout, and the backend won't
 *   save us either — measured 2026-08-23, Supavisor transaction mode
 *   (:6543) DROPS the client's `statement_timeout` startup parameter, so
 *   the session runs under the ROLE default (2min), three times this
 *   route's 40s `maxDuration`. An unbounded await therefore pins the
 *   response stream until the platform kill — which lands AFTER headers
 *   are sent on a streaming render, so the viewer gets truncated HTML
 *   that never hydrates (the recurring "watch page crashed" report;
 *   kills cluster in deploy cold windows, when every cache entry misses
 *   at once and the pool saturates).
 *
 * - Rejection → warn + resolve `fallback`. A rejection inside a streamed
 *   Suspense child does not stay in its box: React falls back to the
 *   nearest error boundary, which is the ROUTE-level one, so one failed
 *   decoration (a related rail, the clips panel) replaced the whole watch
 *   page — player, chat and all. Every read this wrapper guards is a
 *   decoration; none of them justifies that trade.
 *
 * 10s default: far above any healthy read here (all settle well under 1s
 * against a healthy pool), low enough that the pre-shell slots and the
 * streamed tail both close the stream with >20s of `maxDuration` to
 * spare. Grep runtime logs for `[watch:degraded]` to count how often
 * containment actually fires in production.
 */
export const SLOT_DEADLINE_MS = 10_000;

export function withSlotDeadline<T>(
  label: string,
  fallback: T,
  run: () => Promise<T>,
  deadlineMs: number = SLOT_DEADLINE_MS,
): Promise<T> {
  return withQueryDeadline(deadlineMs, run).catch((err: unknown) => {
    if (err instanceof QueryDeadlineError) {
      console.warn(`[watch:degraded] ${label}: slot deadline ${deadlineMs}ms exceeded`);
    } else {
      console.warn(`[watch:degraded] ${label}:`, err);
    }
    return fallback;
  });
}
