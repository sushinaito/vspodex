/**
 * The youtube_quota_usage ledger — the ONE write path and read path for the
 * table, shared by the worker's poll loop and the web's user-triggered
 * imports.
 *
 * This SQL used to exist verbatim in apps/worker/src/lib/quota.ts and
 * apps/web/lib/youtube/quota.ts (plus a third copy in the WebSub callback),
 * hand-written against this package's schema; a drift in one silently
 * desynced the two spend counters. Both apps now call these functions with
 * their own db handle and their own quota day (Pacific-day resolution lives
 * in @tsukimi/platform's youtubeQuotaDay, which this package deliberately
 * does not depend on).
 *
 * Policy is intentionally NOT here: how each app reacts to the numbers
 * (worker throttle modes at 0.8/0.95, web import ceiling at 0.6) is an
 * app-level decision; only the ledger mechanics are shared.
 */
import { sql, type SQL } from 'drizzle-orm';

/** Anything with a Drizzle-compatible `.execute(sql)` — both apps' clients. */
export interface SqlExecutor {
  /**
   * Raw rows, untyped by design: postgres-js returns timestamps as strings
   * and callers shape them with an explicit `as X[]` cast + coercion at the
   * seam (see mapCandidateRow in the worker's classifier). Typing this as
   * Record<string, unknown>[] would force every one of those casts through
   * `unknown` for no added safety.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(query: SQL): Promise<any[]>;
}

/**
 * Atomically add `units` to the (usageDate, apiKeySuffix) ledger row.
 * Failures do NOT propagate — quota recording is observability, not
 * correctness; callers may still wrap this in their own logging.
 */
export async function addYouTubeQuotaUsage(
  dbi: SqlExecutor,
  usageDate: string,
  apiKeySuffix: string,
  units: number,
): Promise<void> {
  if (units <= 0 || !apiKeySuffix) return;
  await dbi.execute(sql`
    INSERT INTO youtube_quota_usage (usage_date, api_key_suffix, units_used, calls_count, updated_at)
    VALUES (${usageDate}, ${apiKeySuffix}, ${units}, 1, now())
    ON CONFLICT (usage_date, api_key_suffix)
    DO UPDATE SET units_used = youtube_quota_usage.units_used + ${units},
                  calls_count = youtube_quota_usage.calls_count + 1,
                  updated_at = now()
  `);
}

/** Total ordinary units, with strict accounting after cutover. Unknown denies. */
export async function readYouTubeQuotaUnitsUsed(
  dbi: SqlExecutor,
  usageDate: string,
): Promise<number> {
  try {
    const rows = (await dbi.execute(sql`
      SELECT youtube_accounted_units(${usageDate}::date)::int AS total
    `)) as Array<{ total: number | null }>;
    const total = rows[0]?.total;
    return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : Infinity;
  } catch (err) {
    console.error('youtube-quota: ledger read failed; denying optional work', {
      usageDate,
      error: String(err),
    });
    return Infinity;
  }
}

/** Worker pacing excludes protected status and the reserved comments subset.
 * Read both counters in one statement under the same snapshot/cutover rule.
 * A missing control row or unreadable ledger must never look like a fresh day.
 */
export async function readYouTubeQuotaBudget(
  dbi: SqlExecutor,
  usageDate: string,
): Promise<{ unitsUsed: number; backgroundUnitsUsed: number }> {
  try {
    const rows = await dbi.execute(sql`
      WITH usage AS MATERIALIZED (
        SELECT youtube_accounted_units(${usageDate}::date)::int AS total
      )
      SELECT usage.total,
        CASE WHEN c.strict_since IS NOT NULL AND ${usageDate}::date >= c.strict_since
          THEN coalesce((SELECT ordinary-comments FROM youtube_admission_day WHERE usage_date = ${usageDate}::date), 0)
          ELSE usage.total END AS background
      FROM youtube_status_control c CROSS JOIN usage WHERE c.id
    `) as Array<{ total: number | null; background: number | null }>;
    const { total, background } = rows[0] ?? {};
    if (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 &&
        typeof background === 'number' && Number.isSafeInteger(background) && background >= 0 && background <= total) {
      return { unitsUsed: total, backgroundUnitsUsed: background };
    }
  } catch (err) {
    console.error('youtube-quota: budget read failed; denying work', { usageDate, error: String(err) });
  }
  return { unitsUsed: Infinity, backgroundUnitsUsed: Infinity };
}
