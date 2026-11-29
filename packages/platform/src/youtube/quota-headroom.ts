/**
 * 30-second, Pacific-day-keyed cache around a YouTube quota-usage reader.
 *
 * Worker `getQuotaSnapshot` and web `hasYouTubeQuotaHeadroom` both used to
 * own this cache. The two copies drifted in shape (full throttle snapshot vs
 * a boolean) while agreeing on the mechanics that actually matter: TTL 30s,
 * key on `youtubeQuotaDay()`, drop the entry the instant that day rolls so
 * a stale "exhausted" verdict cannot survive Google's reset.
 *
 * Policy stays in the apps — worker 0.8/0.95 modes, web 0.6 ceiling — because
 * those are product decisions, not ledger mechanics. The reader is injected
 * so this package never depends on `@tsukimi/db`.
 */

const DEFAULT_TTL_MS = 30_000;

export interface QuotaUsage {
  unitsUsed: number;
  backgroundUnitsUsed?: number;
  usageDate: string;
}

export interface QuotaUsageCache {
  getUnitsUsed: () => Promise<QuotaUsage>;
  invalidate: () => void;
  /**
   * Worker poll-tick prelude only (the web never calls either): `mark()` just
   * before the batch is sent, then `prime` with the batch's sample, its
   * wall-clock send time (the TTL runs from it) and that mark. Applies only to
   * a current-day sample not sent in the future, with a mark this cache issued.
   * Once primed, a sample replaces the cache only if it was sent after the
   * cache's last settlement; otherwise the stricter count of each field is
   * kept, and a read for a quota day that has since ended leaves the cache alone.
   */
  mark: () => number;
  prime: (usage: QuotaUsage, sentAt: number, mark: number) => boolean;
}

export function makeQuotaUsageCache(args: {
  ttlMs?: number;
  readUnitsUsed: (usageDate: string) => Promise<number | Omit<QuotaUsage, 'usageDate'>>;
  quotaDay: () => string;
  /** Test seam. Production callers omit this and get `Date.now`. */
  now?: () => number;
}): QuotaUsageCache {
  const ttlMs = args.ttlMs ?? DEFAULT_TTL_MS;
  const now = args.now ?? Date.now;

  // Sends and settlements take the next number of one logical sequence, so
  // ordering never depends on the wall clock (a correction can reorder it).
  let seq = 0;
  // One sample, or several merged: `fetchedAt` is the latest wall-clock send
  // time (the TTL runs from it), `settled` the sequence number of the latest
  // settlement.
  let cached: { usage: QuotaUsage; fetchedAt: number; settled: number } | null = null;
  // Set by the first prime (the worker's native poll tick; the web and
  // PostgreSQL never prime). A request's send time does not order database
  // snapshots, so from then on a sample is newer than the cache only if it was
  // sent after the cache's last settlement; one that overlapped keeps the
  // stricter count of each field. A delayed or reordered sample can then never
  // lower a balance the cache has seen, while a later one still replaces it
  // (a denied read or a mode change recovers).
  let ordered = false;
  // An absent background count is the total, as the worker getter reads it.
  const stricter = (a: QuotaUsage, b: QuotaUsage): QuotaUsage => ({
    unitsUsed: Math.max(a.unitsUsed, b.unitsUsed),
    backgroundUnitsUsed: Math.max(a.backgroundUnitsUsed ?? a.unitsUsed, b.backgroundUnitsUsed ?? b.unitsUsed),
    usageDate: a.usageDate,
  });
  /** Settle a current-day sample sent at sequence `sent` and wall-clock `sentAt`. */
  const apply = (usage: QuotaUsage, sent: number, sentAt: number): QuotaUsage => {
    const held = cached && cached.usage.usageDate === usage.usageDate ? cached : null;
    const settled = ++seq;
    cached = held && sent < held.settled
      ? { usage: stricter(held.usage, usage), fetchedAt: Math.max(held.fetchedAt, sentAt), settled }
      : { usage: { ...usage }, fetchedAt: sentAt, settled };
    return { ...cached.usage };
  };

  return {
    async getUnitsUsed() {
      const usageDate = args.quotaDay();
      const fetchedAt = now();
      const age = cached ? fetchedAt - cached.fetchedAt : Infinity;
      // A corrected clock must not keep a future-dated balance or failed read.
      if (cached && cached.usage.usageDate === usageDate && age >= 0 && age < ttlMs) {
        return { ...cached.usage };
      }

      const sent = ++seq;
      const value = await args.readUnitsUsed(usageDate);
      const usage = { ...(typeof value === 'number' ? { unitsUsed: value } : value), usageDate };
      if (!ordered) {
        cached = { usage, fetchedAt, settled: ++seq };
        return { ...usage };
      }
      // A read for a quota day that has since ended answers its caller only: it
      // must not evict the new day's sample.
      if (args.quotaDay() !== usageDate) return { ...usage };
      return apply(usage, sent, fetchedAt);
    },
    invalidate() {
      cached = null;
    },
    mark() {
      return ++seq;
    },
    prime(usage, sentAt, mark) {
      if (!Number.isFinite(sentAt) || sentAt > now() || usage.usageDate !== args.quotaDay()) return false;
      if (!Number.isInteger(mark) || mark < 1 || mark > seq) return false;
      ordered = true;
      apply(usage, mark, sentAt);
      return true;
    },
  };
}
