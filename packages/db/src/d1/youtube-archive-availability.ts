import type { AnyD1Database } from 'drizzle-orm/d1';

/**
 * Archive availability on YouTube rows (`public__stream.archive_unavailable_at`), D1 only.
 *
 * The column is D1-only DDL (scripts/d1-migration/stream-availability-schema.mjs), so it is read and written here
 * through raw SQL and is absent from the generated schema. A row is stamped when the worker's archive-availability
 * lane confirms the archive private or removed on YouTube, and cleared when YouTube lists it as public or unlisted
 * again.
 *
 * Raw functions: each takes the binding, issues one read or one atomic batch, never retries and runs no I/O at import
 * time. The worker store wraps every call in withD1YouTubeCommit. Input is validated before any statement; an
 * unexpected receipt throws "Unknown archive-availability <op> acknowledgement; do not retry". Every query and update
 * names its index (no ANALYZE stats on D1: without it the updates walk every ended row through the status index) and
 * spells a partial-index predicate exactly as the index defines it. The slice and flagged selections are keyset pages:
 * the rows strictly after a cursor id, in id order, read through an id-ordered index with no sort, so a caller pages
 * through a range of any size and each page reads about its own rows. The writes never touch updated_at (the 6-hour
 * backoff of visible scheduled rows), and no trigger on public__stream reads the column (the upgrade's readback
 * checks).
 */
type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
type Row = Record<string, unknown>;

/** The daily slice divides rows by the first hex digit of their UUID id. */
export const ARCHIVE_SLICES = 16;
/** Row ids per mark or clear statement. */
export const ARCHIVE_WRITE_LIMIT = 50;
/** Largest read a selection may ask for. */
export const ARCHIVE_READ_LIMIT = 5000;
export const YOUTUBE_ARCHIVE_AVAILABILITY_DAILY_JOB = 'youtube-archive-availability-daily';

export interface ArchiveCandidate {
  rowId: string;
  videoId: string;
  /** True when the row carries a stamp now. */
  unavailable: boolean;
}
export interface ArchiveSelection {
  rows: ArchiveCandidate[];
  /** More rows matched than the limit; the rows are the first `limit`. */
  truncated: boolean;
}
export interface ArchiveWrite { rowId: string; videoId: string }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const videoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const stampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const HEX = '0123456789abcdef';

function invalid(op: string): never { throw new Error(`Invalid archive-availability ${op} input`); }
function unknown(op: string): never { throw new Error(`Unknown archive-availability ${op} acknowledgement; do not retry`); }
const isUuid = (v: unknown): v is string => typeof v === 'string' && uuid.test(v);

function limitArg(op: string, limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > ARCHIVE_READ_LIMIT) invalid(op);
  return limit;
}
function stampArg(op: string, value: unknown): string {
  if (typeof value !== 'string' || !stampPattern.test(value)) invalid(op);
  return value;
}
function rowIds(op: string, ids: readonly unknown[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > ARCHIVE_WRITE_LIMIT
    || ids.some(v => !isUuid(v)) || new Set(ids).size !== ids.length) invalid(op);
  return [...ids] as string[];
}

/** A keyset cursor: '' (from the start) or a row id; with `prefix`, an id that starts with it. */
function cursorArg(op: string, value: unknown, prefix = ''): string {
  if (value === '' || (isUuid(value) && value.startsWith(prefix))) return value as string;
  invalid(op);
}

/** For a keyset page: every row is strictly after the cursor, in ascending id order, and starts with `prefix`. */
interface Keyset { cursor: string; prefix: string }

/** Reads limit+1 rows so a truncated selection is visible; every row must be a well-formed candidate. */
async function select(op: string, binding: Binding, sql: string, params: readonly unknown[], limit: number, keyset?: Keyset): Promise<ArchiveSelection> {
  const result = await binding.prepare(sql).bind(...params, limit + 1).all<Row>();
  const rows: unknown = result?.results;
  if (!result || result.success !== true || !Array.isArray(rows) || rows.length > limit + 1) unknown(op);
  const out: ArchiveCandidate[] = [];
  const seen = new Set<string>();
  let previous = keyset?.cursor ?? '';
  for (const r of rows as unknown[]) {
    const row = r as Row | null;
    if (!row || typeof row !== 'object' || !isUuid(row.rowId) || typeof row.videoId !== 'string' || !videoIdPattern.test(row.videoId)
      || (row.unavailable !== 0 && row.unavailable !== 1) || seen.has(row.rowId)) unknown(op);
    // A keyset page that is out of order, repeats or precedes its cursor, or leaves its range, could make the caller's
    // paging loop stall or skip rows.
    if (keyset && (row.rowId <= previous || !row.rowId.startsWith(keyset.prefix))) unknown(op);
    previous = row.rowId;
    seen.add(row.rowId);
    out.push({ rowId: row.rowId, videoId: row.videoId, unavailable: row.unavailable === 1 });
  }
  return { rows: out.slice(0, limit), truncated: out.length > limit };
}

/** One batch [UPDATE … RETURNING id,platform_video_id; SELECT changes()]. meta.changes includes trigger writes, so
 * the direct count is the changes() row, and the RETURNING array must match it and list only requested ids. */
async function mutate(op: string, binding: Binding, sql: string, params: readonly unknown[], ids: readonly string[]): Promise<ArchiveWrite[]> {
  const response = await binding.batch<Row>([binding.prepare(sql).bind(...params), binding.prepare('SELECT changes() AS affected_count')]);
  if (!Array.isArray(response) || response.length !== 2
    || response.some((r: { success?: unknown; results?: unknown } | null) => !r || r.success !== true || !Array.isArray(r.results))) unknown(op);
  const [mutation, receipt] = response as [typeof response[number], typeof response[number]];
  const changed = mutation.results as Row[], receipts = receipt.results as Row[];
  const count = changed.length, total = mutation.meta?.changes;
  if (count > ids.length || typeof total !== 'number' || !Number.isSafeInteger(total) || total < count
    || receipts.length !== 1 || receipts[0]?.affected_count !== count) unknown(op);
  const requested = new Set(ids);
  if (changed.some((r: Row | null) => !r || !isUuid(r.id) || !requested.has(r.id) || typeof r.platform_video_id !== 'string')
    || new Set(changed.map((r: Row) => r.id)).size !== changed.length) unknown(op);
  return changed.map((r: Row) => ({ rowId: r.id as string, videoId: r.platform_video_id as string }));
}

const CANDIDATE = 's.id AS rowId,s.platform_video_id AS videoId,(s.archive_unavailable_at IS NOT NULL) AS unavailable';

// ?1 = the earliest actual_end_at, ?2 = limit+1. The partial end-time index holds visible ended rows only.
const ENDED_SINCE = `SELECT ${CANDIDATE} FROM public__stream s INDEXED BY public__stream_ended_recent_idx
 WHERE s.status='ended' AND s.is_hidden=false AND s.actual_end_at>=?1 AND s.platform='youtube'
 ORDER BY s.actual_end_at DESC,s.id LIMIT ?2`;

// ?1 = the cursor, or for the first page the slice's digit itself (which sorts before every id that starts with it),
// ?2 = the next character (so every id starting with the digit is below it), ?3 = limit+1. The primary key is walked
// in id order from the cursor, Twitch and hidden rows included, until the page is full: no sort.
const SLICE = `SELECT ${CANDIDATE} FROM public__stream s INDEXED BY sqlite_autoindex_public__stream_1
 WHERE s.id>?1 AND s.id<?2 AND s.status='ended' AND s.is_hidden=0 AND s.platform='youtube' AND s.actual_end_at IS NOT NULL
 ORDER BY s.id LIMIT ?3`;

// ?1 = the cursor ('' for the first page), ?2 = limit+1. The partial index holds the stamped rows only, keyed by id, so
// a page reads its own entries in id order: no sort, and nothing before the cursor.
const FLAGGED = `SELECT ${CANDIDATE} FROM public__stream s INDEXED BY public__stream_archive_unavailable_idx
 WHERE s.archive_unavailable_at IS NOT NULL AND s.id>?1 AND s.status='ended' AND s.is_hidden=0 AND s.platform='youtube'
 ORDER BY s.id LIMIT ?2`;

// ?1 = the stamp, ?2 = JSON array of row ids. Only unstamped ended YouTube rows change; an earlier stamp is kept.
// Pinned to the primary key: the status equality would otherwise pick the status index and walk every ended row.
const MARK = `UPDATE public__stream INDEXED BY sqlite_autoindex_public__stream_1 SET archive_unavailable_at=?1
 WHERE id IN (SELECT value FROM json_each(?2)) AND platform='youtube' AND status='ended' AND archive_unavailable_at IS NULL
 RETURNING id,platform_video_id`;

// ?1 = JSON array of row ids. Pinned to the primary key like MARK.
const CLEAR = `UPDATE public__stream INDEXED BY sqlite_autoindex_public__stream_1 SET archive_unavailable_at=NULL
 WHERE id IN (SELECT value FROM json_each(?1)) AND archive_unavailable_at IS NOT NULL
 RETURNING id,platform_video_id`;

/** Visible ended YouTube rows that ended at or after `fromStamp`, newest first. */
export async function selectArchivesEndedSince(binding: Binding, fromStamp: string, limit: number): Promise<ArchiveSelection> {
  const from = stampArg('ended-since', fromStamp), n = limitArg('ended-since', limit);
  return select('ended-since', binding, ENDED_SINCE, [from], n);
}

/** One keyset page of the visible ended YouTube rows whose id starts with hex digit `slice` (0..15): the rows after
 * `after` ('' for the first page, else an id in the slice), in id order. */
export async function selectArchiveSlice(binding: Binding, slice: number, after: string, limit: number): Promise<ArchiveSelection> {
  if (typeof slice !== 'number' || !Number.isInteger(slice) || slice < 0 || slice >= ARCHIVE_SLICES) invalid('slice');
  const lo = HEX[slice]!;
  const cursor = cursorArg('slice', after, lo), n = limitArg('slice', limit);
  return select('slice', binding, SLICE, [cursor || lo, String.fromCharCode(lo.charCodeAt(0) + 1)], n, { cursor, prefix: lo });
}

/** One keyset page of the stamped visible ended YouTube rows: the rows after `after` ('' for the first page, else a row
 * id), in id order. */
export async function selectFlaggedArchives(binding: Binding, after: string, limit: number): Promise<ArchiveSelection> {
  const cursor = cursorArg('flagged', after), n = limitArg('flagged', limit);
  return select('flagged', binding, FLAGGED, [cursor], n, { cursor, prefix: '' });
}

/** Stamps the listed unstamped ended YouTube rows with `stamp`; the rows that changed. */
export async function markArchivesUnavailable(binding: Binding, ids: readonly string[], stamp: string): Promise<ArchiveWrite[]> {
  const list = rowIds('mark', ids), at = stampArg('mark', stamp);
  return mutate('mark', binding, MARK, [at, JSON.stringify(list)], list);
}

/** Clears the listed stamped rows; the rows that changed. */
export async function clearArchivesUnavailable(binding: Binding, ids: readonly string[]): Promise<ArchiveWrite[]> {
  const list = rowIds('clear', ids);
  return mutate('clear', binding, CLEAR, [JSON.stringify(list)], list);
}
