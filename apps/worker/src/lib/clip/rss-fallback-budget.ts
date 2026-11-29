import { sql, type SqlExecutor } from '@tsukimi/db';
import { resolveYouTubeDailyQuotaLimit } from '@tsukimi/platform';
import { nextGoogleQuotaResetIso } from '../google-quota-day';
import { log } from '../log';
import { ClipQuotaDeferred, type ClipQuotaBudget } from './quota';

export const CLIP_RSS_FALLBACK_DAILY_UNITS = 300;
export const CLIP_RSS_FALLBACK_SWEEP_UNITS = 100;
export const CLIP_RSS_FALLBACK_MAX_PCT = 0.75;
const MAX_UNITS_PER_CHANNEL = 20;
type Source = 'push' | 'sweep';
export interface ClipRecoveryStore { reserve(source: Source, units: number, signal?: AbortSignal): Promise<boolean> }
type ReservationDb = SqlExecutor | ClipRecoveryStore;
let denied = new WeakMap<ReservationDb, Partial<Record<Source, number>>>();
// A run-local cap says nothing about another run's parent budget.
let exhaustedParents = new WeakSet<ClipQuotaBudget>();
let admissions = new WeakMap<ReservationDb, Partial<Record<Source, Promise<void>>>>();

export function resetClipRssFallbackBudget(): void {
  denied = new WeakMap(); exhaustedParents = new WeakSet(); admissions = new WeakMap();
}

/**
 * One same-source admission at a time, so a refusal is seen before the next
 * reservation. A cancelled waiter stops waiting at once and releases only its
 * own gate: later waiters still queue behind the unresolved holder.
 */
async function serialized(dbi: ReservationDb, source: Source, admit: () => Promise<void>,
  signal?: AbortSignal): Promise<void> {
  const previous = admissions.get(dbi)?.[source] ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  admissions.set(dbi, { ...admissions.get(dbi), [source]: previous.then(() => current) });
  try {
    if (signal) {
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try { await Promise.race([previous, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
      // An expired request must not start a reservation after waiting its turn.
      signal.throwIfAborted();
    } else await previous;
    await admit();
  } finally { release(); }
}

export interface ClipRssFallbackBudget extends ClipQuotaBudget {
  /** `signal` scopes cancellation to one request; the budget is reused without it. */
  beforeRequest(units: number, signal?: AbortSignal): Promise<void>;
}

/**
 * Every HTTP attempt, including adapter retries/key rotations, must reserve first.
 * `onReserved` fires once the persistent reservation commits, before the shared
 * admission runs, so callers can tell a spent reservation from a free denial.
 */
export function createClipRssFallbackBudget(
  dbi: ReservationDb,
  source: Source,
  parent: ClipQuotaBudget,
  onReserved?: () => void,
): ClipRssFallbackBudget {
  let spent = 0;
  return {
    async beforeRequest(units, signal) {
      if (!Number.isSafeInteger(units) || units <= 0 || spent + units > MAX_UNITS_PER_CHANNEL)
        throw new ClipQuotaDeferred('run_budget');
      signal?.throwIfAborted();
      // Reserve locally before the first await too, so overlapping callbacks
      // cannot each observe the same per-channel allowance.
      spent += units;
      // Recheck, reserve and admit under the source lock; the HTTP request runs
      // after release. Otherwise calls already queued behind the first shared
      // refusal would each spend a reservation before seeing it.
      await serialized(dbi, source, () => admit(units, signal), signal);
    }
  };

  async function admit(units: number, signal?: AbortSignal) {
    if (exhaustedParents.has(parent)) throw new ClipQuotaDeferred('run_budget');
    const now = Date.now();
    if ((denied.get(dbi)?.[source] ?? 0) > now) throw new ClipQuotaDeferred('quota');
    const defer = () => denied.set(dbi, {
      ...denied.get(dbi),
      [source]: Math.min(now + 5 * 60_000, Date.parse(nextGoogleQuotaResetIso(now))),
    });
    const sweepUnits = source === 'sweep' ? units : 0;
    const quotaCeiling = Math.floor(resolveYouTubeDailyQuotaLimit(
      process.env.YOUTUBE_DAILY_QUOTA_LIMIT,
    ) * CLIP_RSS_FALLBACK_MAX_PCT);
    try {
      // Fresh, fail-closed lookup, including the strict shared ledger. Each
      // store serializes the persistent budget row and owns its quota day.
      const rows = 'reserve' in dbi ? (await dbi.reserve(source, units, signal) ? [{}] : []) : await dbi.execute(sql`
        INSERT INTO clip_rss_fallback_budget
          (id, usage_date, units_reserved, sweep_units_reserved)
        SELECT true, (now() AT TIME ZONE 'America/Los_Angeles')::date,
          ${units}, ${sweepUnits}
        WHERE youtube_accounted_units((clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date)
          + ${units} < ${quotaCeiling}
        ON CONFLICT (id) DO UPDATE SET
          usage_date = EXCLUDED.usage_date,
          units_reserved = CASE WHEN clip_rss_fallback_budget.usage_date < EXCLUDED.usage_date
            THEN EXCLUDED.units_reserved
            ELSE clip_rss_fallback_budget.units_reserved + EXCLUDED.units_reserved END,
          sweep_units_reserved = CASE WHEN clip_rss_fallback_budget.usage_date < EXCLUDED.usage_date
            THEN EXCLUDED.sweep_units_reserved
            ELSE clip_rss_fallback_budget.sweep_units_reserved + EXCLUDED.sweep_units_reserved END,
          updated_at = now()
        WHERE clip_rss_fallback_budget.usage_date < EXCLUDED.usage_date
          OR (clip_rss_fallback_budget.usage_date = EXCLUDED.usage_date
            AND clip_rss_fallback_budget.units_reserved + EXCLUDED.units_reserved
              <= ${CLIP_RSS_FALLBACK_DAILY_UNITS}
            AND clip_rss_fallback_budget.sweep_units_reserved + EXCLUDED.sweep_units_reserved
              <= ${CLIP_RSS_FALLBACK_SWEEP_UNITS})
        RETURNING units_reserved
      `);
      if (!rows.length) { defer(); throw new ClipQuotaDeferred('quota'); }
    } catch (err) {
      if (!(err instanceof ClipQuotaDeferred)) {
        defer();
        log.warn('clip-rss: fallback budget unavailable', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw new ClipQuotaDeferred('quota');
    }
    // No refund if the existing shared admission denies this request afterward.
    onReserved?.();
    try {
      await parent.beforeRequest(units);
    } catch (err) {
      // Every retry would spend another reservation first. A run-budget refusal
      // pauses only this parent; a shared refusal or dependency failure pauses
      // the source until the normal recheck or Pacific reset.
      if (err instanceof ClipQuotaDeferred && err.reason === 'run_budget') exhaustedParents.add(parent);
      else defer();
      throw err;
    }
  }
}
