// Frozen PostgreSQL oracle. Query code copied verbatim from
// apps/web/app/(account)/admin/quota/page.tsx at 6e343ca8 (lines 2, 16, 22-37); only the
// function wrapper and its return are added. Never edit.
import { getDb, sql } from '@tsukimi/db';

export async function adminQuotaReportSource(today: string) {
  const db = getDb();
  // Today's per-key breakdown.
  const todayRows = await db.execute<{ apiKeySuffix: string; unitsUsed: number; callsCount: number }>(sql`
    SELECT api_key_suffix AS "apiKeySuffix",units_used::int AS "unitsUsed",calls_count::int AS "callsCount"
    FROM youtube_quota_report WHERE usage_date=${today}::date ORDER BY units_used DESC
  `);

  // Last 7 days aggregated across keys.
  const trend = await db.execute<{ date: string; total_units: number; total_calls: number }>(sql`
    SELECT to_char(usage_date, 'YYYY-MM-DD') AS date,
           SUM(units_used)::int AS total_units,
           SUM(calls_count)::int AS total_calls
    FROM youtube_quota_report
    WHERE usage_date >= ${today}::date - interval '6 days'
    GROUP BY usage_date
    ORDER BY usage_date DESC
  `);
  return { todayRows, trend };
}
