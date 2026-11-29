import {
  createD1Db, clipVideo, clipChannel, channel, channelPlatformLink, stream, streamCollaborator,
  eq, and, inArray, isNull, isNotNull, withD1YouTubeCommit, readYouTubeQuotaBudget, CLIP_D1_BUDGET_MS,
} from '@tsukimi/db/d1';
import type { AnyD1Database } from 'drizzle-orm/d1';
import { buildHostTokens, type HostTokens } from '../link-reverse-mentions';
import { createQuotaSnapshotGetter } from '../quota';
import { createClipQuotaBudget } from './quota';
import { YOUTUBE_LINK_LIMIT, youtubeLinkSnapshot, type YouTubeLinkSnapshot } from './ingest-memory';
import type { ClipIngestStore } from './store';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bytes = new TextEncoder();
function bounded(value: unknown, limit = 262144) {
  if (bytes.encode(JSON.stringify(value)).byteLength > limit) throw new Error('Clip payload exceeds byte limit');
}
function boundCount(count: number, limit: number) {
  if (!Number.isSafeInteger(count) || count < 0 || count > limit) throw new Error('Clip count exceeds limit');
}
function validId(id: string) { if (!uuid.test(id)) throw new Error('Invalid clip UUID'); }
function videoId(id: string) { if (typeof id !== 'string' || !id || id.length > 256 || id.includes('\0')) throw new Error('Invalid clip video ID'); }

/** Keep the source real/float4 value and its shortest round-trip decimal.
 * SQLite REAL is double precision; writing an unrounded classifier result
 * would change later votes and the DTO when compared with PostgreSQL.
 */
function confidence(value: number | null | undefined): number | null | undefined {
  if (value == null) return value;
  const rounded = Math.fround(value);
  if (!Number.isFinite(value) || value < 0 || value > 1 || (value !== 0 && rounded === 0)) throw new Error('Invalid clip confidence');
  for (let digits = 1; digits <= 9; digits++) {
    const decimal = Number(rounded.toPrecision(digits));
    if (Math.fround(decimal) === rounded) return decimal;
  }
  throw new Error('Unrepresentable clip confidence');
}
function confidences<T extends { languageConfidence?: number | null; spanConfidence?: number | null }>(values: T): T {
  return {
    ...values,
    ...('languageConfidence' in values ? { languageConfidence: confidence(values.languageConfidence) } : {}),
    ...('spanConfidence' in values ? { spanConfidence: confidence(values.spanConfidence) } : {}),
  };
}

/** Native D1 only. No PostgreSQL factory, environment switch, HTTP or retry.
 * Give each sweep a store (or reset its caches at the existing sweep boundary).
 */
export function createD1ClipIngestStore(binding: Binding, options: { quotaSnapshot?: ClipIngestStore['quotaSnapshot'] } = {}): ClipIngestStore {
  const db = createD1Db(binding);
  // The daemon passes the poll runtime's getter so clips share its cached read.
  const quotaSnapshot = options.quotaSnapshot ?? createQuotaSnapshotGetter(async day => {
    try { return await withD1YouTubeCommit(1000, () => readYouTubeQuotaBudget(db, day)); }
    catch { return { unitsUsed: Infinity, backgroundUnitsUsed: Infinity }; }
  });
  let aliasCache: Promise<string[]> | undefined, tokenCache: Promise<HostTokens[]> | undefined;
  let linkCache: { at: number; links: Promise<YouTubeLinkSnapshot | null> } | undefined;
  const read = async<T>(run: () => Promise<T[]>, limit: number, signal?: AbortSignal): Promise<T[]> => {
    const rows = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, run, signal);
    if (!Array.isArray(rows) || rows.length > limit) throw new Error('Invalid or oversized clip query result');
    bounded(rows); return rows;
  };
  // meta.changes is not a statement's own row count: it also includes rows
  // written by triggers on the target table (the derived search index follows
  // a title or name) and, for a later statement of the same batch, the index's
  // deferred segment writes. changes() read next in the batch reports only the
  // preceding statement's own rows, so that is what each bound is checked on.
  const direct = (mutation: { success?: boolean; meta?: { changes?: number } } | undefined, receipt: { success?: boolean; results?: unknown[] } | undefined): number | undefined => {
    const row = receipt?.results?.[0] as { affected_count?: unknown } | undefined, count = row?.affected_count, total = mutation?.meta?.changes;
    return mutation?.success === true && receipt?.success === true && receipt.results?.length === 1 && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
      && typeof total === 'number' && Number.isSafeInteger(total) && total >= count ? count : undefined;
  };
  const write = async (query: { toSQL(): { sql: string; params: unknown[] } }, signal?: AbortSignal) => {
    signal?.throwIfAborted(); const q = query.toSQL(); bounded(q);
    const r = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, async () => await binding.batch([binding.prepare(q.sql).bind(...q.params), binding.prepare('SELECT changes() AS affected_count')]), signal);
    const count = Array.isArray(r) && r.length === 2 ? direct(r[0], r[1]) : undefined;
    if (count === undefined || count > 1 || (count === 0 && r[0]!.meta.changes !== 0)) throw new Error('Unknown clip write acknowledgement');
  };
  return {
    quotaSnapshot,
    createBudget: (limit) => createClipQuotaBudget(limit, quotaSnapshot),
    assertInput(entries, requestedLimit = entries.length) {
      boundCount(requestedLimit, 50); boundCount(entries.length, 50); bounded(entries, 1048576);
      for (const entry of entries) { videoId(entry.videoId); bounded(entry); }
    },
    async existing(clipChannelId, videoIds, signal) {
      signal?.throwIfAborted(); validId(clipChannelId); boundCount(videoIds.length, 50); videoIds.forEach(videoId);
      if (!videoIds.length) return [];
      return read(() => db.select({
        platformVideoId: clipVideo.platformVideoId, detectedLanguage: clipVideo.detectedLanguage,
        detectedLanguageSource: clipVideo.detectedLanguageSource, languageConfidence: clipVideo.languageConfidence,
        languageClassifierVersion: clipVideo.languageClassifierVersion, licenseNumber: clipVideo.licenseNumber,
        durationSeconds: clipVideo.durationSeconds, isShort: clipVideo.isShort
      }).from(clipVideo)
        .where(and(eq(clipVideo.clipChannelId, clipChannelId), inArray(clipVideo.platformVideoId, [...videoIds]))).limit(51), 50, signal);
    },
    async updateVideo(clipChannelId, id, values, signal) {
      signal?.throwIfAborted(); validId(clipChannelId); videoId(id); bounded(values);
      await write(db.update(clipVideo).set(confidences(values)).where(and(eq(clipVideo.clipChannelId, clipChannelId), eq(clipVideo.platformVideoId, id))), signal);
    },
    async insertVideoWithTalents(values, talents, signal) {
      signal?.throwIfAborted(); validId(values.clipChannelId); videoId(values.platformVideoId); bounded(values); boundCount(talents.length, 500);
      for (const t of talents) { validId(t.channelId); if (typeof t.isPrimary !== 'boolean') throw new Error('Invalid clip primary marker'); }
      // Fresh command-local identity gates the second statement. A losing
      // platform/video conflict cannot attach its talents to the winner.
      const id = crypto.randomUUID();
      const insertion = db.insert(clipVideo).values({ ...confidences(values), id }).onConflictDoNothing().returning({ id: clipVideo.id }).toSQL();
      const payload = JSON.stringify(talents); bounded(payload);
      const response = await withD1YouTubeCommit(CLIP_D1_BUDGET_MS, async () => await binding.batch([
        binding.prepare(insertion.sql).bind(...insertion.params),
        binding.prepare('SELECT changes() AS affected_count'),
        binding.prepare(`INSERT INTO public__clip_video_talent(clip_video_id,channel_id,is_primary,published_at)
          SELECT c.id,json_extract(t.value,'$.channelId'),json_extract(t.value,'$.isPrimary'),c.published_at
          FROM public__clip_video c CROSS JOIN json_each(?) t WHERE c.id=?
          ON CONFLICT DO NOTHING`).bind(payload, id),
        binding.prepare('SELECT changes() AS affected_count'),
      ]), signal);
      const inserted = Array.isArray(response) && response.length === 4 ? direct(response[0], response[1]) : undefined;
      const linked = inserted === undefined ? undefined : direct(response[2], response[3]);
      if (inserted === undefined || linked === undefined || !Array.isArray(response[0]?.results)
        || response[0].results.length !== inserted || inserted > 1 || response[0].results.some((r: { id?: string }) => r.id !== id)
        || (inserted === 0 && response[0].meta.changes !== 0)
        || linked > talents.length || (inserted === 0 && linked !== 0)) throw new Error('Unknown clip batch acknowledgement; reconcile before retry');
      return response[0].results.length === 1;
    },
    async updateChannel(id, values, signal) { signal?.throwIfAborted(); validId(id); bounded(values); await write(db.update(clipChannel).set(confidences(values)).where(eq(clipChannel.id, id)), signal); },
    async missingProfiles(limit, signal) {
      signal?.throwIfAborted(); boundCount(limit, 200); if (!limit) return [];
      return read(() => db.select({ id: clipChannel.id, platformChannelId: clipChannel.platformChannelId }).from(clipChannel).where(isNull(clipChannel.avatarUrl)).limit(limit), limit, signal);
    },
    async findSource(platform, id, signal) {
      signal?.throwIfAborted(); if (!['youtube', 'twitch'].includes(platform)) throw new Error('Invalid clip source platform'); videoId(id);
      return (await read(() => db.select({ id: stream.id, channelId: stream.channelId }).from(stream).where(and(eq(stream.platform, platform), eq(stream.platformVideoId, id))).limit(1), 1, signal))[0];
    },
    async approvedTalentIds(id, signal) {
      signal?.throwIfAborted(); validId(id);
      const rows = await read(() => db.select({ channelId: streamCollaborator.matchedChannelId }).from(streamCollaborator)
        .where(and(eq(streamCollaborator.streamId, id), eq(streamCollaborator.reviewStatus, 'approved'), isNotNull(streamCollaborator.matchedChannelId))).limit(501), 500, signal);
      return rows.flatMap(r => r.channelId ? [r.channelId] : []);
    },
    async findYouTubeChannel(id, signal) {
      signal?.throwIfAborted(); videoId(id);
      return (await read(() => db.select({ id: channelPlatformLink.channelId }).from(channelPlatformLink)
        .where(and(eq(channelPlatformLink.platform, 'youtube'), eq(channelPlatformLink.platformChannelId, id))).limit(1), 1, signal))[0]?.id ?? null;
    },
    async aliases(signal) {
      signal?.throwIfAborted();
      aliasCache ??= read(() => db.select({ displayName: channel.displayName, aliases: channel.aliases }).from(channel).limit(501), 500, signal).then(rows => {
        const out = new Set<string>(); for (const r of rows) { if (r.displayName) out.add(r.displayName); for (const a of r.aliases ?? []) if (a) out.add(a); } return [...out];
      }).catch(error => { aliasCache = undefined; throw error; });
      const result = await aliasCache; signal?.throwIfAborted(); return result;
    },
    async rosterTokens(signal) {
      signal?.throwIfAborted();
      tokenCache ??= read(() => db.select({
        channelId: channel.id, slug: channel.slug, displayName: channel.displayName, aliases: channel.aliases,
        platform: channelPlatformLink.platform, platformChannelId: channelPlatformLink.platformChannelId, platformHandle: channelPlatformLink.platformHandle
      })
        .from(channel).leftJoin(channelPlatformLink, eq(channelPlatformLink.channelId, channel.id))
        .where(and(eq(channel.isActive, true), eq(channel.reviewStatus, 'approved'))).limit(1001), 1000, signal)
        .then(buildHostTokens).catch(error => { tokenCache = undefined; throw error; });
      const result = await tokenCache; signal?.throwIfAborted(); return result;
    },
    async youtubeLinks(signal, options = {}) {
      signal?.throwIfAborted();
      const now = Date.now(), age = linkCache ? now - linkCache.at : NaN;
      if (!linkCache || (options.maxAgeMs !== undefined && !(age >= 0 && age < options.maxAgeMs))) {
        // One bounded read; past 2,000 rows or 256 KiB the snapshot is null, not an error.
        const entry = { at: now, links: withD1YouTubeCommit(CLIP_D1_BUDGET_MS, () => db.select({ platformChannelId: channelPlatformLink.platformChannelId, channelId: channelPlatformLink.channelId })
          .from(channelPlatformLink).where(eq(channelPlatformLink.platform, 'youtube')).orderBy(channelPlatformLink.platformChannelId).limit(YOUTUBE_LINK_LIMIT + 1), signal)
          .then(rows => { if (!Array.isArray(rows)) throw new Error('Invalid clip link snapshot'); return youtubeLinkSnapshot(rows); }) };
        linkCache = entry;
        entry.links.catch(() => { if (linkCache === entry) linkCache = undefined; });
      }
      const result = await linkCache.links; signal?.throwIfAborted(); return result;
    },
    resetCaches() { aliasCache = undefined; tokenCache = undefined; linkCache = undefined; },
  };
}
