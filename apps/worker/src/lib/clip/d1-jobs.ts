import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  createD1Db, clipChannel, clipVideo, eq, and, gt, isNull, isNotNull, sql, withD1YouTubeCommit,
  selectClipPushWork, settleClipPushEvents, reserveClipRssFallback, CLIP_D1_BUDGET_MS, repairClipOrphans, restoreNamedClip
} from '@tsukimi/db/d1';
import { resolveYouTubeDailyQuotaLimit } from '@tsukimi/platform';
import { tokenMatches } from '../link-reverse-mentions';
import { createD1ClipIngestStore } from './d1-store';
import type { ClipJobsStore } from './jobs-store';
type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bytes = new TextEncoder();

/** Explicit worker runtime injection. Construct once and share it across jobs;
 * no environment selection, provider configuration, timer or service is added.
 */
export function createD1ClipJobsStore(binding: Binding, options: { quotaSnapshot?: ClipJobsStore['quotaSnapshot'] } = {}): ClipJobsStore {
  const base = createD1ClipIngestStore(binding, options), db = createD1Db(binding);
  const bounded = (n: number, max: number) => { if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new Error('Clip job limit exceeded'); };
  const read = async<T>(run: () => Promise<T[]>, limit: number, signal?: AbortSignal) => {
    const rows = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, run, signal); if (!Array.isArray(rows) || rows.length > limit || bytes.encode(JSON.stringify(rows)).byteLength > 262144) throw new Error('Clip job result bound exceeded'); return rows;
  };
  const write = async (id: string, query: { toSQL(): { sql: string; params: unknown[] } }, signal?: AbortSignal) => {
    signal?.throwIfAborted(); if (!uuid.test(id)) throw new Error('Invalid clip channel ID'); const q = query.toSQL(); const r = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, async () => await binding.prepare(q.sql).bind(...q.params).run(), signal);
    if (!r.success || !Number.isSafeInteger(r.meta?.changes) || r.meta.changes < 0 || r.meta.changes > 1) throw new Error('Unknown clip channel acknowledgement');
  };
  return {
    ...base,
    recovery: { reserve: (source, units, signal) => reserveClipRssFallback(binding, { source, units, dailyLimit: resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT) }, signal) },
    async selectChannels(kind, limit, signal) {
      signal?.throwIfAborted(); bounded(limit, 600); if (kind !== 'rss' && kind !== 'deep') throw new Error('Invalid clip selection kind'); if (!limit) return [];
      const ordered = kind === 'rss' ? clipChannel.lastRssPolledAt : clipChannel.lastPolledAt;
      return read(() => db.select({ id: clipChannel.id, platformChannelId: clipChannel.platformChannelId, uploadsPlaylistId: clipChannel.uploadsPlaylistId, language: clipChannel.language, languageSource: clipChannel.languageSource, displayName: clipChannel.displayName })
        .from(clipChannel).where(eq(clipChannel.reviewStatus, 'approved')).orderBy(sql`${ordered} ASC NULLS FIRST`, clipChannel.id).limit(limit), limit, signal);
    },
    async stampRss(id, at, signal) { await write(id, db.update(clipChannel).set({ lastRssPolledAt: at }).where(eq(clipChannel.id, id)), signal); },
    async stampRssMany(ids, at, signal) {
      signal?.throwIfAborted();
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 90 || new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && uuid.test(id))) throw new Error('Invalid clip stamp group');
      // One statement and its changes() receipt. The column only orders the sweep;
      // an unknown outcome is reported, never retried.
      const q = db.update(clipChannel).set({ lastRssPolledAt: at }).where(sql`${clipChannel.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`).toSQL();
      const r = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, async () => await binding.batch([binding.prepare(q.sql).bind(...q.params), binding.prepare('SELECT changes() AS affected_count')]), signal);
      const count = (Array.isArray(r) ? r[1]?.results?.[0] as { affected_count?: unknown } | undefined : undefined)?.affected_count, total = Array.isArray(r) ? r[0]?.meta?.changes : undefined;
      if (!Array.isArray(r) || r.length !== 2 || r[0]?.success !== true || r[1]?.success !== true || r[1].results?.length !== 1
        || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > ids.length
        || typeof total !== 'number' || !Number.isSafeInteger(total) || total < count) throw new Error('Unknown clip stamp acknowledgement');
    },
    async demoteUnlicensed(id, signal) { await write(id, db.update(clipChannel).set({ reviewStatus: 'pending', updatedAt: new Date() }).where(eq(clipChannel.id, id)), signal); },
    async selectPush(limit, signal) { return (await selectClipPushWork(binding, limit, signal)).events; },
    settlePush: (ids, signal) => settleClipPushEvents(binding, ids, signal),
    repairOrphans: (limit, signal) => repairClipOrphans(binding, limit, signal),
    async revisitHidden(options = {}) {
      options.signal?.throwIfAborted(); const limit = options.limit ?? 20000; bounded(limit, 20000); if (!limit) return { examined: 0, restored: 0 };
      let cursor: string | undefined, examined = 0, restored = 0;
      while (examined < limit) {
        const size = Math.min(200, limit - examined);
        const rows = await read(() => db.select({ id: clipVideo.id, title: clipVideo.title }).from(clipVideo)
          .where(and(eq(clipVideo.status, 'hidden'), isNull(clipVideo.sourceChannelId), isNotNull(clipVideo.sourcePlatformVideoId), cursor ? gt(clipVideo.id, cursor) : undefined))
          .orderBy(clipVideo.id).limit(size), size, options.signal);
        if (!rows.length) break;
        const tokens = await base.rosterTokens(options.signal);
        for (const row of rows) {
          options.signal?.throwIfAborted(); examined++; cursor = row.id;
          const hay = row.title.toLowerCase(), talents = tokens.filter(t => t.chipTokens.some(token => tokenMatches(hay, token))).map(t => t.channelId);
          if (!talents.length) continue;
          if (options.dryRun || await restoreNamedClip(binding, { id: row.id, title: row.title, talents }, options.signal)) restored++;
        }
        if (rows.length < size) break;
      }
      return { examined, restored };
    },
  };
}
