import { withQueryDeadline, QueryDeadlineError } from '@tsukimi/db';

/**
 * Hard deadline for optional server-rendered data.
 *
 * A Suspense fallback does not cancel or bound its underlying promise: if a
 * Supavisor read never settles, the response stream remains open until the
 * platform kills the function. Optional rails and badges should instead
 * resolve to their empty state and cancel their request-owned reads.
 *
 * 6s, deliberately ABOVE cachedQuery's 5s soft deadline: on a cold or
 * stalled cache entry, cachedQuery keeps its already-started read after
 * the 5s cache escape, so a shorter value here abandons reads that would have
 * succeeded moments later and hides the rail for no reason. The watch
 * page's slot deadline (10s) leans the same way.
 */
export const OPTIONAL_DATA_DEADLINE_MS = 6_000;

export function withOptionalDataDeadline<T>(
  label: string,
  fallback: T,
  run: () => Promise<T>,
  deadlineMs: number = OPTIONAL_DATA_DEADLINE_MS,
): Promise<T> {
  return withQueryDeadline(deadlineMs, run).catch((err: unknown) => {
    if (err instanceof QueryDeadlineError) {
      console.warn(`[optional-data:degraded] ${label}: deadline ${deadlineMs}ms exceeded`);
    } else {
      console.warn(`[optional-data:degraded] ${label}:`, err);
    }
    return fallback;
  });
}
