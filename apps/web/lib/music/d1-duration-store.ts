import { currentQueryAbortSignal } from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { NativeWebBinding } from '@/lib/db/native-web-context';

export interface MusicDurationCandidate { id: string; platformVideoId: string; durationSeconds: number | null }
export interface MusicDurationCorrection { id: string; seconds: number }

const utf8 = new TextEncoder();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_ROWS = 5000;
const ROWS_PER_STATEMENT = 500;
const INT4_MAX = 2147483647;

// The partial index holds only approved, active rows, so the read stops at the
// limit instead of walking pending, rejected or retired performances. The
// predicate is spelled as the index defines it, and the index is pinned. The
// source had no ORDER BY; this is the index's own order (release time, then
// storage order), which needs no sort and makes a bounded run deterministic.
const READ = `SELECT id,platform_video_id AS platformVideoId,duration_seconds AS durationSeconds
  FROM public__performance INDEXED BY public__performance_released_idx
  WHERE platform='youtube' AND review_status='approved' AND is_active=true
  ORDER BY released_at ASC NULLS FIRST,rowid ASC LIMIT ?1`;
// Seek from the previous page's immutable UUID. An empty lower bound includes
// every UUID on the first page, including the all-zero value.
const READ_PAGE = `SELECT id,platform_video_id AS platformVideoId,duration_seconds AS durationSeconds
  FROM public__performance
  WHERE id > ?2 AND platform='youtube' AND review_status='approved' AND is_active=true
  ORDER BY id ASC LIMIT ?1`;
// One JSON parameter per statement keeps each statement within D1's bound
// parameter and SQL size limits; every row is a primary-key lookup.
const WRITE = `UPDATE public__performance SET duration_seconds=v.seconds,updated_at=?2
  FROM (SELECT json_extract(value,'$[0]') AS id,json_extract(value,'$[1]') AS seconds FROM json_each(?1)) AS v
  WHERE public__performance.id=v.id`;

function counted(meta: { rows_read?: unknown; rows_written?: unknown } | undefined) {
  return Number.isSafeInteger(meta?.rows_read) && (meta!.rows_read as number) >= 0
    && Number.isSafeInteger(meta?.rows_written) && (meta!.rows_written as number) >= 0;
}

/** Catalog read and corrections for the internal duration refresh. One D1 call
 * for the read and one atomic batch for all corrections of a request. Invalid,
 * failed or lost acknowledgements throw; nothing here retries or falls back.
 */
export function createD1MusicDurationStore(binding: NativeWebBinding) {
  return {
    async candidates(limit: number, cursor?: string | null): Promise<MusicDurationCandidate[]> {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ROWS) throw Error('Invalid duration refresh limit');
      if (cursor != null && !uuid.test(cursor)) throw Error('Invalid duration refresh cursor');
      const receipts = await withD1YouTubeCommit(5000, () => binding.batch<MusicDurationCandidate>([
        cursor === undefined ? binding.prepare(READ).bind(limit) : binding.prepare(READ_PAGE).bind(limit, cursor ?? ''),
      ]), currentQueryAbortSignal());
      const receipt = Array.isArray(receipts) && receipts.length === 1 ? receipts[0] : undefined;
      if (receipt?.success !== true || !Array.isArray(receipt.results) || receipt.results.length > limit
        || !counted(receipt.meta) || receipt.meta.rows_written !== 0
        || utf8.encode(JSON.stringify(receipts)).length > 2 * 1024 * 1024) {
        throw Error('Invalid music duration read receipt; do not retry');
      }
      const seen = new Set<string>();
      return receipt.results.map(row => {
        if (!row || typeof row.id !== 'string' || !uuid.test(row.id) || seen.has(row.id)
          || typeof row.platformVideoId !== 'string' || !row.platformVideoId
          || (row.durationSeconds !== null && (!Number.isInteger(row.durationSeconds)
            || row.durationSeconds < -INT4_MAX - 1 || row.durationSeconds > INT4_MAX))) {
          throw Error('Invalid music duration read receipt; do not retry');
        }
        seen.add(row.id);
        return { id: row.id, platformVideoId: row.platformVideoId, durationSeconds: row.durationSeconds };
      });
    },
    async apply(corrections: MusicDurationCorrection[], now: Date): Promise<void> {
      if (!Array.isArray(corrections) || corrections.length > MAX_ROWS) throw Error('Invalid duration correction count');
      if (!(now instanceof Date) || !Number.isFinite(now.valueOf())) throw Error('Invalid duration correction time');
      if (!corrections.length) return;
      const ids = new Set<string>();
      for (const c of corrections) {
        if (!c || typeof c.id !== 'string' || !uuid.test(c.id) || ids.has(c.id)
          || !Number.isInteger(c.seconds) || c.seconds < 1 || c.seconds > INT4_MAX) throw Error('Invalid duration correction');
        ids.add(c.id);
      }
      const at = now.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
      const sizes: number[] = [];
      const statements: Parameters<NativeWebBinding['batch']>[0] = [];
      for (let i = 0; i < corrections.length; i += ROWS_PER_STATEMENT) {
        const chunk = corrections.slice(i, i + ROWS_PER_STATEMENT);
        sizes.push(chunk.length);
        statements.push(binding.prepare(WRITE).bind(JSON.stringify(chunk.map(c => [c.id, c.seconds])), at));
      }
      // All statements commit or none do. After dispatch the outcome is only
      // known from the acknowledgement, so any doubt is reported, not replayed.
      const receipts = await withD1YouTubeCommit(15000, () => binding.batch(statements), currentQueryAbortSignal());
      if (!Array.isArray(receipts) || receipts.length !== statements.length
        || utf8.encode(JSON.stringify(receipts)).length > 64 * 1024
        || receipts.some((r, i) => r?.success !== true || !Array.isArray(r.results) || r.results.length !== 0
          || !counted(r.meta) || !Number.isSafeInteger(r.meta.changes)
          || r.meta.changes < 0 || r.meta.changes > sizes[i]!)) {
        throw Error('Unknown music duration write acknowledgement; do not retry');
      }
    },
  };
}
