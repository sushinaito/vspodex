import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';

export type CommandBinding = Pick<AnyD1Database, 'prepare' | 'batch'>;
export type CommandRow = Record<string, unknown>;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
export const utf8Bytes = (value: string): number => encoder.encode(value).byteLength;

/** Most text a single response may carry. The signed remote transport refuses
 * anything above 4 MiB, so a page is cut well below that. */
export const COMMAND_PAGE_BYTES = 3 * 1024 * 1024;
const READ_TIMEOUT_MS = 10_000;

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid command identity');
  return value;
}

interface Receipt { results: CommandRow[]; meta: { rows_read: number; rows_written: number; changes?: number } }
/** A result is accepted only with a complete, well-formed acknowledgement.
 * Anything else is an unknown outcome: the caller stops and nothing retries. */
function receipt(value: unknown, maxRows: number, readOnly: boolean): Receipt {
  const row = value as { success?: unknown; results?: unknown; meta?: { rows_read?: unknown; rows_written?: unknown } } | null;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!row || typeof row !== 'object' || row.success !== true || !Array.isArray(row.results) || row.results.length > maxRows
    || row.results.some((r) => !r || typeof r !== 'object' || Array.isArray(r))
    || !count(row.meta?.rows_read) || !count(row.meta?.rows_written) || (readOnly && row.meta?.rows_written !== 0)) {
    throw new Error('Invalid command receipt; outcome unknown, do not retry');
  }
  return row as Receipt;
}

/** One bounded read. No retry and no fallback: a thrown error is final. */
export async function readRows(
  binding: CommandBinding,
  sql: string,
  params: ReadonlyArray<string | number | null>,
  options: { maxRows: number; maxBytes?: number; signal?: AbortSignal },
): Promise<CommandRow[]> {
  options.signal?.throwIfAborted();
  const response = await withD1YouTubeCommit(READ_TIMEOUT_MS, async () => binding.prepare(sql).bind(...params).all(), options.signal);
  const { results } = receipt(response, options.maxRows, true);
  if (utf8Bytes(JSON.stringify(results)) > (options.maxBytes ?? COMMAND_PAGE_BYTES) + 4096) throw new Error('Command page exceeds its byte bound');
  return results;
}

/** One atomic D1 batch. Every statement must acknowledge; the whole batch has
 * either committed or rolled back, and an unclear answer is never replayed. */
export async function writeBatch(
  binding: CommandBinding,
  statements: ReadonlyArray<{ sql: string; params: ReadonlyArray<string | number | null>; maxRows?: number }>,
  signal?: AbortSignal,
): Promise<Receipt[]> {
  signal?.throwIfAborted();
  if (!statements.length || statements.length > 50) throw new Error('Invalid command batch size');
  const response: unknown = await withD1YouTubeCommit(READ_TIMEOUT_MS,
    async () => binding.batch(statements.map((s) => binding.prepare(s.sql).bind(...s.params))), signal);
  if (!Array.isArray(response) || response.length !== statements.length) throw new Error('Unknown command batch outcome; do not retry');
  const out = response.map((value, index) => receipt(value, statements[index]!.maxRows ?? 0, false));
  if (utf8Bytes(JSON.stringify(out.map((r) => r.results))) > 262144) throw new Error('Command batch receipt exceeds its byte bound');
  return out;
}

/** The one RETURNING row of a single-row change, or null only when the
 * receipt proves nothing was written. No row with a recorded write (a
 * committed change whose rows were lost), or a row with none, is an unknown
 * outcome: never reported as "nothing changed", never retried. */
export function changedRow(value: Receipt, what: string): CommandRow | null {
  const row = value.results[0] ?? null, { rows_written: written, changes } = value.meta;
  // Each counter on its own: a row needs a recorded write and, when reported,
  // a change; no row needs zero of both. Either may exceed one (index writes,
  // and changes that triggers on the row make), so only agreement is checked.
  const agrees = row ? written > 0 && (changes === undefined || changes > 0) : written === 0 && (changes === undefined || changes === 0);
  if (!agrees) throw new Error(`Invalid ${what} receipt; outcome unknown, do not retry`);
  return row;
}

/** SQL text for "rows of `cte`, in `order`, up to a byte budget". The first
 * row is always returned; a single row above the budget raises in SQL instead
 * of being truncated or crossing the boundary. `total` tells the caller
 * whether another page remains. */
export function boundedPageSql(cte: string, columns: readonly string[], guarded: string, budgetParam: string, order = 'id'): string {
  return `bounded AS (SELECT *,row_number() OVER(ORDER BY ${order}) ordinal,sum(cost) OVER(ORDER BY ${order}) bytes,count(*) OVER() total FROM ${cte})
    SELECT ${columns.map((c) => c === guarded
      ? `CASE WHEN ordinal=1 AND cost>${budgetParam} THEN json_extract('invalid oversized command row','$') ELSE ${c} END AS ${c}`
      : c).join(',')},total FROM bounded WHERE bytes<=${budgetParam} OR ordinal=1 ORDER BY ${order}`;
}

/** Leaner form of the same byte-bounded page for large walks: one running
 * total, no page count. The caller asks again from its last row until a page
 * comes back empty. `order` must be unique per row. */
export function boundedWalkSql(source: string, columns: readonly string[], guarded: string, budgetParam: string, order: string): string {
  return `SELECT ${columns.map((c) => c === guarded
    ? `CASE WHEN bytes=cost AND cost>${budgetParam} THEN json_extract('invalid oversized command row','$') ELSE ${c} END AS ${c}`
    : c).join(',')} FROM(SELECT *,sum(cost) OVER(ORDER BY ${order} ROWS UNBOUNDED PRECEDING) AS bytes FROM(${source}))
    WHERE bytes<=${budgetParam} OR bytes=cost ORDER BY ${order}`;
}

