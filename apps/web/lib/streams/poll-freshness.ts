interface PollFreshnessRow {
  lastSuccessfulPollAt: Date | string | null;
  pollIntervalSeconds: number;
}

export interface PollFreshness {
  oldestOverdue: Date | null;
  ageMs: number | null;
  overdueCount: number;
  totalCount: number;
  neverPolledCount: number;
}

/**
 * Summarise successful snapshot freshness per channel, never attempt time.
 *
 * Every channel has its own expected cadence (live channels are frequent,
 * inactive channels can be 30 minutes). A link is only overdue after both its
 * configured cadence and the global grace have elapsed.
 *
 * Unknown-success links (lastSuccessfulPollAt == null) are tracked separately in
 * neverPolledCount and are NOT counted as overdue: a just-approved channel
 * awaiting its first poll is normal operation, not staleness. This keeps the
 * invariant overdueCount > 0 ⇒ oldestOverdue/ageMs non-null.
 */
/**
 * How far past its own cadence a link may drift before the UI calls it stale.
 *
 * The worker's `LIVE_ONLY_FLOOR_SECONDS` (apps/worker/src/cli/poll.ts) must
 * stay at or below this, in seconds. The floor is the slowest cadence the
 * quota throttle may impose, so a floor above this grace makes throttled — but
 * entirely healthy — polling raise the staleness banner on its own.
 */
export const POLL_FRESHNESS_GRACE_MS = 10 * 60 * 1_000;

export function summarizePollFreshness(
  rows: PollFreshnessRow[],
  now = new Date(),
  graceMs = POLL_FRESHNESS_GRACE_MS,
): PollFreshness {
  const nowMs = now.getTime();
  let oldestOverdue: Date | null = null;
  let overdueCount = 0;
  let neverPolledCount = 0;

  for (const row of rows) {
    if (row.lastSuccessfulPollAt == null) {
      neverPolledCount += 1;
      continue;
    }

    const polledAt = new Date(row.lastSuccessfulPollAt);
    const ageMs = Math.max(0, nowMs - polledAt.getTime());
    const allowedAgeMs = Math.max(0, row.pollIntervalSeconds) * 1_000 + graceMs;
    if (ageMs <= allowedAgeMs) continue;

    overdueCount += 1;
    if (oldestOverdue == null || polledAt < oldestOverdue) {
      oldestOverdue = polledAt;
    }
  }

  return {
    oldestOverdue,
    ageMs: oldestOverdue == null ? null : Math.max(0, nowMs - oldestOverdue.getTime()),
    overdueCount,
    totalCount: rows.length,
    neverPolledCount,
  };
}
