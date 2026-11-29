/** Native D1 port of the shared accounting mechanics in ../youtube-quota.ts.
 * Callers still supply the Pacific quota day and enforce their existing policy.
 * A recorded observation is never an admission to dispatch a YouTube request.
 */
import {sql} from 'drizzle-orm';
import type {AnyD1Database} from 'drizzle-orm/d1';
import {SQLiteAsyncDialect} from 'drizzle-orm/sqlite-core';
import type {D1DB} from './index';
import {youtubeAdmissionDay, youtubeQuotaUsage, youtubeStatusControl} from './schema';

type QuotaDb = Pick<D1DB, 'all' | 'run'>;
type Budget = {unitsUsed: number; backgroundUnitsUsed: number};
const denied = (): Budget => ({unitsUsed: Infinity, backgroundUnitsUsed: Infinity});
const int32Max = 2_147_483_647;

function assertQuotaDay(day: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000-')) {
    throw new Error('Invalid quota day');
  }
  const date = new Date(day + 'T00:00:00.000Z');
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error('Invalid quota day');
  }
}

/** Same atomic observation increment. Unknown write outcomes propagate to the
 * caller without a retry: this legacy observation does not carry a receipt ID.
 */
export async function addYouTubeQuotaUsage(
  db: QuotaDb, usageDate: string, apiKeySuffix: string, units: number,
): Promise<void> {
  if ((typeof units === 'number' && units <= 0) || !apiKeySuffix) return;
  assertQuotaDay(usageDate);
  if (!Number.isInteger(units) || units <= 0 || units > int32Max) {
    throw new Error('Invalid quota units');
  }
  await db.run(sql`
    INSERT INTO ${youtubeQuotaUsage}
      (usage_date, api_key_suffix, units_used, calls_count, updated_at)
    VALUES (${usageDate}, ${apiKeySuffix}, ${units}, 1,
      strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')
    ON CONFLICT (usage_date, api_key_suffix) DO UPDATE SET
      units_used = units_used + excluded.units_used,
      calls_count = calls_count + 1,
      updated_at = excluded.updated_at
  `);
}

/** Explicit port of youtube_accounted_units(date), plus the worker's ordinary
 * lane projection. Both numbers come from one SQL snapshot. strict_since,
 * rather than the mutable mode label, selects the authoritative ledger.
 */
function accountingSQL(usageDate: string) {
  assertQuotaDay(usageDate);
  return sql`
    WITH requested AS (SELECT ${usageDate} AS day),
    accounted AS (
      SELECT c.strict_since, requested.day,
        CASE WHEN c.strict_since IS NOT NULL AND requested.day >= c.strict_since
          THEN coalesce((SELECT ordinary + status FROM ${youtubeAdmissionDay}
            WHERE usage_date = requested.day), 0)
          ELSE coalesce((SELECT sum(units_used) FROM ${youtubeQuotaUsage}
            WHERE usage_date = requested.day), 0)
        END AS total
      FROM ${youtubeStatusControl} c CROSS JOIN requested WHERE c.id = 1
    )
    SELECT total,
      CASE WHEN strict_since IS NOT NULL AND day >= strict_since
        THEN coalesce((SELECT ordinary-comments FROM ${youtubeAdmissionDay}
          WHERE usage_date = accounted.day), 0)
        ELSE total END AS background
    FROM accounted
  `;
}
async function accounting(db: QuotaDb, usageDate: string) {
  const rows = await db.all<{total: unknown; background: unknown}>(accountingSQL(usageDate));
  return rows[0];
}
// The dialect Drizzle's D1 driver renders with, so the statement below is
// byte-for-byte the SQL and parameters readYouTubeQuotaBudget sends.
const dialect = new SQLiteAsyncDialect();
/** The same budget read as one statement for a caller's batch (the poll-tick prelude). */
export function youtubeQuotaBudgetStatement(binding: Pick<AnyD1Database, 'prepare'>, usageDate: string) {
  const query = dialect.sqlToQuery(accountingSQL(usageDate));
  return binding.prepare(query.sql).bind(...query.params);
}

function validCounter(value: unknown): value is number {
  // The existing SQL casts the function result to int before returning it.
  // Keep that overflow denial instead of accepting a larger SQLite integer.
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= int32Max;
}

export async function readYouTubeQuotaUnitsUsed(db: QuotaDb, usageDate: string): Promise<number> {
  try {
    const row = await accounting(db, usageDate);
    return validCounter(row?.total) ? row.total : Infinity;
  } catch (error) {
    console.error('youtube-quota: D1 ledger read failed; denying optional work', {usageDate, error: String(error)});
    return Infinity;
  }
}

/** The budget read's row rules: int32 counters, background within total, else denied. */
export function decodeYouTubeQuotaBudget(value: unknown): Budget {
  const row = value as {total?: unknown; background?: unknown} | undefined;
  if (validCounter(row?.total) && validCounter(row?.background) && row.background <= row.total) {
    return {unitsUsed: row.total, backgroundUnitsUsed: row.background};
  }
  return denied();
}

export async function readYouTubeQuotaBudget(db: QuotaDb, usageDate: string): Promise<Budget> {
  try {
    return decodeYouTubeQuotaBudget(await accounting(db, usageDate));
  } catch (error) {
    console.error('youtube-quota: D1 budget read failed; denying work', {usageDate, error: String(error)});
  }
  return denied();
}
