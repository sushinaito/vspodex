import { sql, type SQL } from 'drizzle-orm';

/**
 * A future waiting room must not hide the broadcast happening now. Share
 * this order between discovery, refresh eligibility, and collaborator links:
 * live first, then the nearest scheduled stream, then the newest archive.
 * Callers still enforce approval and expiry in their WHERE clauses.
 */
export function externalStreamOrderSql(alias: string): SQL {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error(`externalStreamOrderSql: bad alias ${alias}`);
  }
  const row = sql.raw(alias);
  return sql`
    (${row}.status = 'live') DESC,
    (${row}.status = 'scheduled') DESC,
    CASE WHEN ${row}.status = 'scheduled' THEN ${row}.scheduled_start_at END ASC NULLS LAST,
    COALESCE(${row}.actual_start_at, ${row}.scheduled_start_at, ${row}.created_at) DESC
  `;
}
