/**
 * A per-isolate snapshot of data the page assembles, refreshed at most once
 * per TTL. Workers must not share a pending promise across request contexts
 * (its continuations die with the request that owns the I/O), so only
 * resolved values are kept:
 *
 * - inside the TTL, every request gets the snapshot;
 * - when it is stale, one request refreshes it and the others keep getting
 *   the stale snapshot meanwhile;
 * - with no snapshot yet (a cold isolate), each request loads for itself;
 * - a refresh abandoned mid-load (its request was cancelled) releases its
 *   claim after `abandonMs`;
 * - fills are ordered by when they started (a generation counter, not the
 *   clock), so an older fill never replaces a newer one;
 * - a failed refresh keeps serving the last snapshot and is not retried for
 *   `retryMs` after it failed (measured when it fails, so a slow failure
 *   still gets its cooldown), so an outage does not turn every request into
 *   a retry; a failure older than the snapshot's own fill changes nothing;
 * - the loader gets the last snapshot, so a part that fails can keep its
 *   last good value.
 */
export function createSnapshot<T>(
  load: (now: Date, previous?: T) => Promise<T>,
  ttlMs: number,
  { abandonMs = 30_000, retryMs = 10_000, clock = Date.now }: { abandonMs?: number; retryMs?: number; clock?: () => number } = {},
) {
  let last: { at: number; generation: number; value: T } | undefined;
  let started = 0;
  let refreshing: { generation: number; at: number } | null = null;
  let retryAfter = 0;

  return async function get(now: Date): Promise<T> {
    const at = now.getTime();
    if (last && at - last.at <= ttlMs) return last.value;
    if (last && at < retryAfter) return last.value;
    if (last && refreshing && at - refreshing.at < abandonMs) return last.value;
    const generation = ++started;
    const startedAt = clock();
    // A cold isolate has nothing to serve meanwhile, so its loads are not claimed.
    const claimed = last ? (refreshing = { generation, at }) : null;
    try {
      const value = await load(now, last?.value);
      if (!last || generation > last.generation) last = { at, generation, value };
      return value;
    } catch (error) {
      if (!last) throw error;
      // The cooldown starts when the failure lands: the request's time plus how long the refresh took.
      if (generation > last.generation) retryAfter = Math.max(retryAfter, at + (clock() - startedAt) + retryMs);
      return last.value;
    } finally {
      if (claimed && refreshing === claimed) refreshing = null;
    }
  };
}
