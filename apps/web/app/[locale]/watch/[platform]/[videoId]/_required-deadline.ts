import { withQueryDeadline } from '@tsukimi/db';

/**
 * Required watch identity reads must reject on timeout, never pretend the row
 * is absent. A null fallback would turn a pool stall into a false 404 (and
 * start more fallback queries against the same stalled pool).
 *
 * Keep this INSIDE React cache() so metadata and body share the same attempt,
 * deadline and outcome. cachedQuery's 5s escape hatch only bounds cache lookup;
 * its already-started DB read can remain queued forever.
 *
 * 8s per required read leaves room below maxDuration=40 for every branch:
 * roster 8 + primary slots 10 + tail 10 = 28s;
 * external 8 + 8 + event 10 = 26s;
 * clip 8 + 8 + 8 + optional aside 10 = 34s.
 * These budgets cancel request-owned queries; shared cache refreshes own separate budgets.
 */
export const REQUIRED_READ_DEADLINE_MS = 8_000;

export class WatchReadTimeoutError extends Error {
  constructor(label: string) {
    super(`Watch ${label} lookup exceeded ${REQUIRED_READ_DEADLINE_MS}ms`);
    this.name = 'WatchReadTimeoutError';
  }
}

export async function withRequiredReadDeadline<T>(
  label: string,
  run: () => Promise<T>,
): Promise<T> {
  return withQueryDeadline(REQUIRED_READ_DEADLINE_MS, run, {
    error: () => {
      console.warn(`[watch:required] ${label}: deadline ${REQUIRED_READ_DEADLINE_MS}ms exceeded`);
      return new WatchReadTimeoutError(label);
    },
  });
}
