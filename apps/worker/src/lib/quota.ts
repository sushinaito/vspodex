import { db } from './db';
import { log } from './log';
import { addYouTubeQuotaUsage, readYouTubeQuotaBudget, withQueryDeadline } from '@tsukimi/db';
import { backgroundQuotaLimit } from './poll-quota';
import {
  makeQuotaUsageCache,
  resolveYouTubeDailyQuotaLimit,
  youtubeQuotaDay,
  type QuotaUsage,
} from '@tsukimi/platform';

/**
 * Record an estimated YouTube quota spend. Delegates to the shared ledger
 * writer in @tsukimi/db (addYouTubeQuotaUsage) so the web's user-triggered
 * imports and this loop book against the exact same row shape.
 *
 * Failures here do NOT propagate — quota recording is best-effort.
 */
// Legacy polls can occupy a pool slot throughout a 25-second provider request.
// Allow accounting to wait through that normal path; shutdown has a shorter drain.
export const QUOTA_ACCOUNTING_TIMEOUT_MS = 30_000;
export const QUOTA_ACCOUNTING_DRAIN_MS = 5_000;
export type QuotaAccountingWriter = (usageDate: string, apiKeySuffix: string, units: number, signal: AbortSignal) => Promise<void>;

/** One independent accounting lifetime per worker runtime. The writer owns its
 * bounded database wait; an aborted producer cannot revoke already spent usage.
 */
export function createQuotaAccounting(write: QuotaAccountingWriter) {
  const pendingAccounting = new Map<Promise<void>, AbortController>();

  async function recordQuota(units: number, _op: string, apiKeySuffix: string, owner: AbortController): Promise<void> {
    const usageDate = youtubeQuotaDay();
    try {
      // This spend already happened. An explicit independent owner replaces the
      // poll's async cancellation context without retrying an ambiguous increment.
      await write(usageDate, apiKeySuffix, units, owner.signal);
    } catch (err) {
      // Quota tracking is observability, not correctness. Don't crash the worker
      // if the table isn't reachable for a moment.
      log.error('quota: recordQuota failed', err);
    }
  }

  /** Same as recordQuota but synchronous fire-and-forget (the adapter callback is sync). */
  function recordQuotaFireAndForget(units: number, op: string, apiKeySuffix: string): void {
    const owner = new AbortController();
    const pending = recordQuota(units, op, apiKeySuffix, owner);
    pendingAccounting.set(pending, owner);
    void pending.then(() => pendingAccounting.delete(pending));
  }

  /** Call after stopping producers, before pool close/process exit. New writes
   * arriving during the drain join the same fixed grace period. */
  async function drainQuotaAccounting(): Promise<void> {
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        expired = true;
        for (const owner of pendingAccounting.values()) owner.abort(new Error('Quota accounting shutdown deadline'));
        resolve();
      }, QUOTA_ACCOUNTING_DRAIN_MS);
    });
    try {
      while (pendingAccounting.size && !expired) {
        await Promise.race([Promise.allSettled([...pendingAccounting.keys()]), deadline]);
      }
    } finally { clearTimeout(timer); }
  }

  return { recordQuotaFireAndForget, drainQuotaAccounting };
}

const postgresAccounting = createQuotaAccounting(async (usageDate, apiKeySuffix, units, signal) => {
  await withQueryDeadline(QUOTA_ACCOUNTING_TIMEOUT_MS,
    () => addYouTubeQuotaUsage(db(), usageDate, apiKeySuffix, units), { signal });
});
export const recordQuotaFireAndForget = postgresAccounting.recordQuotaFireAndForget;
export const drainQuotaAccounting = postgresAccounting.drainQuotaAccounting;

// ─────────────────────────────────────────────────────────────────────────────
// Throttle: read-side helpers used by the poll loop to skip non-essential work
// when we're approaching the daily ceiling.
// ─────────────────────────────────────────────────────────────────────────────

export type ThrottleMode =
  | 'normal'      // <80% of background allowance — optional jobs allowed
  | 'live-only'   // 80–95% — restrict optional jobs; roster has a separate pacer
  | 'stop';       // >=95% — stop optional jobs; roster preserves rollover headroom

export interface QuotaSnapshot {
  unitsUsed: number;
  backgroundUnitsUsed: number;
  backgroundLimit: number;
  limit: number;
  pct: number;
  mode: ThrottleMode;
  fetchedAt: number;
  /** Pacific quota date the snapshot reflects (YYYY-MM-DD). */
  usageDate: string;
}

/** A snapshot getter whose cache the native poll-tick prelude can prime (R4):
 * `mark()` just before the batch is sent, `prime` once it is acknowledged. */
export type QuotaSnapshotGetter = (() => Promise<QuotaSnapshot>) & {
  mark(): number;
  prime(usage: QuotaUsage, sentAt: number, mark: number): boolean;
};

/**
 * Read today's total/background quota usage and decide optional-job admission. The usage
 * read is cached for 30 seconds (and keyed on the Pacific billing day) by
 * `makeQuotaUsageCache` so calling this on every channel poll is cheap.
 *
 * "Today" is the *Pacific* day Google bills against, not the UTC one — see
 * packages/platform/src/youtube/quota-day.ts for why reading `current_date`
 * here throttled the poll loop on units Google had already discarded.
 *
 * The cache invalidates immediately when that day rolls over — otherwise the
 * worker could stay in 'stop' mode for up to 30s after the daily quota resets,
 * even though the SQL query would now return 0 units used.
 *
 * Override the daily ceiling via env: YOUTUBE_DAILY_QUOTA_LIMIT. The default
 * and the malformed-value handling live in @tsukimi/platform so the worker,
 * the GH Actions CLIs and the web import actions cannot disagree about where
 * the ceiling is — see packages/platform/src/youtube/quota-limit.ts.
 *
 * Optional jobs taper against the actual background lane, leaving full roster
 * polling to its fair, time-based pacer. pct retains its total/provider meaning
 * for existing consumers; status-check admission remains independent.
 */
export function createQuotaSnapshotGetter(readUnitsUsed: Parameters<typeof makeQuotaUsageCache>[0]['readUnitsUsed']): QuotaSnapshotGetter {
  const usageCache = makeQuotaUsageCache({ readUnitsUsed, quotaDay: youtubeQuotaDay });
  return Object.assign(async function quotaSnapshot(): Promise<QuotaSnapshot> {
    const { unitsUsed, backgroundUnitsUsed = unitsUsed, usageDate } = await usageCache.getUnitsUsed();
    const limit = resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT);
    const backgroundLimit = backgroundQuotaLimit(limit);
    const pct = limit > 0 ? unitsUsed / limit : 0;
    const backgroundPct = backgroundLimit > 0 ? backgroundUnitsUsed / backgroundLimit : Infinity;
    const mode: ThrottleMode = pct >= 0.95 || backgroundPct >= 0.95 ? 'stop' : backgroundPct >= 0.8 ? 'live-only' : 'normal';
    return { unitsUsed, backgroundUnitsUsed, backgroundLimit, limit, pct, mode, fetchedAt: Date.now(), usageDate };
  }, { mark: usageCache.mark, prime: usageCache.prime });
}

// PostgreSQL never primes: its getter keeps the plain type.
export const getQuotaSnapshot: () => Promise<QuotaSnapshot> = createQuotaSnapshotGetter(day => readYouTubeQuotaBudget(db(), day));
