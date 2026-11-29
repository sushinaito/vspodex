import { createD1Db, performance, sql } from '@tsukimi/db/d1';
import type { AnyD1Database } from 'drizzle-orm/d1';
import { readRows, utf8Bytes, uuid, writeBatch, type CommandBinding, type CommandRow } from './d1-receipt';
import type { MusicSeedCandidate, MusicSeedPending, MusicSeedStore } from './music-seed-store';

const PAGE = 1000;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const TYPES = new Set(['cover_video', 'mv', 'original', 'studio_release']);
type Params = Array<string | number | null>;

// Ended, visible streams (the partial index covers exactly those) with no
// performance for their platform video. PostgreSQL's `ORDER BY actual_end_at
// DESC` puts end-less rows first, so they are read as their own first run.
// The predicate is spelled exactly as the partial index's (`is_hidden = false`).
const unseeded = 'NOT EXISTS(SELECT 1 FROM public__performance p WHERE p.platform=s.platform AND p.platform_video_id=s.platform_video_id)';
const columns = 's.id,s.channel_id,s.platform,s.platform_video_id,s.title,s.thumbnail_url,s.actual_start_at,s.actual_end_at';
const withoutEndSql = `SELECT ${columns} FROM public__stream s INDEXED BY public__stream_ended_recent_idx
  WHERE s.status='ended' AND s.is_hidden=false AND s.actual_end_at IS NULL AND (?1 IS NULL OR s.id>?1) AND ${unseeded}
  ORDER BY s.id LIMIT ?2`;
const withEndSql = (continued: boolean) => `SELECT ${columns} FROM public__stream s INDEXED BY public__stream_ended_recent_idx
  WHERE s.status='ended' AND s.is_hidden=false AND s.actual_end_at IS NOT NULL
    ${continued ? 'AND s.actual_end_at<=?1 AND (s.actual_end_at<?1 OR s.id<?2)' : 'AND ?1 IS NULL AND ?2 IS NULL'} AND ${unseeded}
  ORDER BY s.actual_end_at DESC,s.id DESC LIMIT ?3`;
const pendingSql = (continued: boolean) => `SELECT id,title_raw,performance_type,classifier_score,classifier_reason,created_at
  FROM public__performance INDEXED BY public__performance_pending_idx WHERE review_status='pending'
    ${continued ? 'AND created_at<=?1 AND (created_at<?1 OR id<?2)' : 'AND ?1 IS NULL AND ?2 IS NULL'}
  ORDER BY created_at DESC,id DESC LIMIT ?3`;

function when(value: unknown): Date | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !STAMP.test(value)) throw new Error('Invalid music seed timestamp');
  return new Date(value);
}
function candidate(row: CommandRow): MusicSeedCandidate {
  if ((row.platform !== 'youtube' && row.platform !== 'twitch') || typeof row.platform_video_id !== 'string' || typeof row.title !== 'string'
    || (row.thumbnail_url !== null && typeof row.thumbnail_url !== 'string')) throw new Error('Invalid music seed candidate');
  return { streamId: uuid(row.id), channelId: uuid(row.channel_id), platform: row.platform, platformVideoId: row.platform_video_id,
    title: row.title, thumbnailUrl: row.thumbnail_url, startAt: when(row.actual_start_at), endAt: when(row.actual_end_at) };
}

/** Native storage for `seed-music`. Construction performs no I/O. */
export function createD1MusicSeedStore(binding: CommandBinding, options: { pageRows?: number } = {}): MusicSeedStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('Invalid music seed store configuration');
  const page = options.pageRows ?? PAGE;
  if (!Number.isSafeInteger(page) || page < 1 || page > PAGE) throw new Error('Invalid music seed page bound');
  const db = createD1Db(binding as AnyD1Database);
  const limited = (limit: number) => { if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid music seed limit'); };
  const update = async (id: string, set: Record<string, unknown>) => {
    uuid(id);
    // Only a still-pending row is reclassified: an admin decision taken since
    // the read is never overwritten.
    const q = db.update(performance).set(set).where(sql`${performance.id}=${id} AND ${performance.reviewStatus}='pending'`).toSQL();
    await writeBatch(binding, [{ sql: q.sql, params: q.params as Params }]);
  };
  return {
    musicSeedStorage: 'd1',
    async candidates(limit) {
      limited(limit);
      const out: MusicSeedCandidate[] = [];
      let cursor: string | null = null;
      while (out.length < limit) {
        const size = Math.min(page, limit - out.length);
        const rows = await readRows(binding, withoutEndSql, [cursor, size], { maxRows: size });
        out.push(...rows.map(candidate));
        if (rows.length < size) break;
        cursor = rows[rows.length - 1]!.id as string;
      }
      let after: [string, string] | [null, null] = [null, null];
      while (out.length < limit) {
        const size = Math.min(page, limit - out.length);
        const rows = await readRows(binding, withEndSql(after[0] !== null), [after[0], after[1], size], { maxRows: size });
        out.push(...rows.map(candidate));
        if (rows.length < size) break;
        const last = rows[rows.length - 1]!;
        after = [last.actual_end_at as string, last.id as string];
      }
      return out;
    },
    async insertPerformance(values) {
      uuid(values.primaryChannelId); uuid(values.sourceStreamId);
      if (!TYPES.has(values.performanceType) || typeof values.classifierScore !== 'number' || !(values.classifierScore >= 0 && values.classifierScore <= 1)
        || utf8Bytes(JSON.stringify(values)) > 65536) throw new Error('Invalid music seed performance');
      const q = db.insert(performance).values({
        songId: null, primaryChannelId: values.primaryChannelId, platform: values.platform, platformVideoId: values.platformVideoId,
        performanceType: values.performanceType as typeof performance.$inferInsert['performanceType'], titleRaw: values.titleRaw,
        releasedAt: values.releasedAt, durationSeconds: values.durationSeconds, thumbnailUrl: values.thumbnailUrl,
        isArchivedStream: true, sourceStreamId: values.sourceStreamId, isActive: true, reviewStatus: 'pending',
        classifierScore: values.classifierScore, classifierReason: values.classifierReason,
      }).onConflictDoNothing({ target: [performance.platform, performance.platformVideoId] })
        .returning({ platformVideoId: performance.platformVideoId }).toSQL();
      const [result] = await writeBatch(binding, [{ sql: q.sql, params: q.params as Params, maxRows: 1 }]);
      if (result!.results.some((row) => row.platform_video_id !== values.platformVideoId)) throw new Error('Unknown performance acknowledgement; do not retry');
      return result!.results.length === 1;
    },
    async pending(limit) {
      limited(limit);
      const out: MusicSeedPending[] = [];
      let after: [string, string] | [null, null] = [null, null];
      while (out.length < limit) {
        const size = Math.min(page, limit - out.length);
        const rows = await readRows(binding, pendingSql(after[0] !== null), [after[0], after[1], size], { maxRows: size });
        for (const row of rows) {
          if (typeof row.title_raw !== 'string' || typeof row.performance_type !== 'string' || typeof row.created_at !== 'string'
            || (row.classifier_score !== null && typeof row.classifier_score !== 'number')
            || (row.classifier_reason !== null && typeof row.classifier_reason !== 'string')) throw new Error('Invalid pending performance');
          out.push({ id: uuid(row.id), titleRaw: row.title_raw, performanceType: row.performance_type,
            classifierScore: row.classifier_score as number | null, classifierReason: row.classifier_reason as string | null });
        }
        if (rows.length < size) break;
        const last = rows[rows.length - 1]!;
        after = [last.created_at as string, last.id as string];
      }
      return out;
    },
    async rejectPending(id, at) {
      await update(id, { reviewStatus: 'rejected', isActive: false, classifierScore: null, classifierReason: 'reclassified-negative', updatedAt: at });
    },
    async reclassifyPending(id, verdict, at) {
      if (!TYPES.has(verdict.type)) throw new Error('Invalid music seed verdict');
      await update(id, { performanceType: verdict.type, classifierScore: verdict.score, classifierReason: verdict.reason, updatedAt: at });
    },
  };
}
