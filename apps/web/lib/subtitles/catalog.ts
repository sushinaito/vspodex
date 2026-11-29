import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1SubtitleCatalogStore } from './d1-catalog-store';
import { getDb, stream, channel, streamClassification, sql, and, eq, isNotNull, visibleArchiveStream } from '@tsukimi/db';
import { cachedQuery } from '@/lib/cached-query';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { archiveFacetCounts, buildArchiveFilterConditions } from '@/lib/streams/queries';
import { streamSelect, rowToCard } from '@/lib/streams/card-projection';
import { EMPTY_FACET_COUNTS, type ArchiveFilterState } from '@/lib/streams/archive-filters';
import type { SubtitleQueueItem, SubtitleQueueSnapshot } from './catalog-model';

export const SUBTITLE_PAGE_SIZE = 24;
export const SUBTITLE_QUEUE_LIMIT = 12;
const publishedAt = sql<Date>`(select max(st.updated_at) from subtitle_track st
  where st.platform = ${stream.platform}::text and st.platform_video_id = ${stream.platformVideoId})`;
const base = [eq(stream.status, 'ended'), visibleArchiveStream, isNotNull(stream.actualEndAt),
  sql`exists (select 1 from subtitle_track st where st.platform = ${stream.platform}::text
    and st.platform_video_id = ${stream.platformVideoId})`];
export type SubtitleCategory = 'all' | 'chat' | 'other';
const chat = sql`coalesce(${streamClassification.streamType}, ${stream.topicSlug}, '') in ('chat', 'freechat')`;

export const getSubtitleFacets = cachedQuery(async () => {
  if (skipBuildTimeQuery()) return EMPTY_FACET_COUNTS;
  const native = getNativeWebStore(createD1SubtitleCatalogStore);
  if (native) return native.facets();
  return archiveFacetCounts(base);
}, ['subtitle-catalog-facets-v1'], { revalidate: 1800 });

export const getSubtitleStats = cachedQuery(async () => {
  const empty = { hours: 0, members: 0, recent: 0, chat: 0, other: 0 };
  if (skipBuildTimeQuery()) return empty;
  const native = getNativeWebStore(createD1SubtitleCatalogStore);
  if (native) return native.stats();
  const [row] = await getDb().select({
    hours: sql<number>`round(coalesce(sum(greatest(0, extract(epoch from (${stream.actualEndAt} - ${stream.actualStartAt})))), 0) / 3600)::int`,
    members: sql<number>`count(distinct ${channel.id})::int`,
    recent: sql<number>`count(*) filter (where ${publishedAt} >= now() - interval '7 days')::int`,
    chat: sql<number>`count(*) filter (where ${chat})::int`,
    other: sql<number>`count(*) filter (where not (${chat}))::int`,
  }).from(stream).innerJoin(channel, eq(channel.id, stream.channelId))
    .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id)).where(and(...base));
  return row ?? empty;
}, ['subtitle-catalog-stats-v1'], { revalidate: 1800 });

export const getSubtitleArchive = cachedQuery(async (filters: ArchiveFilterState, type: SubtitleCategory) => {
  if (skipBuildTimeQuery()) return { rows: [], total: 0, page: 1 };
  const native = getNativeWebStore(createD1SubtitleCatalogStore);
  if (native) return native.archive(filters, type);
  const conditions = [...base, ...buildArchiveFilterConditions(filters)];
  if (type !== 'all') conditions.push(type === 'chat' ? chat : sql`not (${chat})`);
  const db = getDb();
  // Sequential, and counts never touch the TOASTed cue arrays.
  const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id)).where(and(...conditions));
  const total = Number(count?.n ?? 0);
  const page = Math.max(1, Math.min(filters.page, Math.ceil(total / SUBTITLE_PAGE_SIZE)));
  const order = filters.sort === 'old' ? sql`${publishedAt} asc`
    : filters.sort === 'long' ? sql`(${stream.actualEndAt} - ${stream.actualStartAt}) desc nulls last` : sql`${publishedAt} desc`;
  const rows = await db.select({ ...streamSelect, publishedAt }).from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id)).where(and(...conditions))
    .orderBy(order, sql`${stream.id} asc`).limit(SUBTITLE_PAGE_SIZE).offset((page - 1) * SUBTITLE_PAGE_SIZE);
  return { rows: rows.map((row) => ({ ...rowToCard(row), publishedAt: new Date(row.publishedAt).toISOString() })), total, page };
}, ['subtitle-catalog-page-v1'], { revalidate: 300 });

// The queue API owns the only cache (60s active / 300s empty). Do not wrap
// this read in cachedQuery: its stale-while-revalidate result would get a
// fresh CDN lifetime and keep an old snapshot alive on a quiet page.
// Page HTML deliberately does not embed this rapidly changing snapshot.
export async function getSubtitleQueue(): Promise<SubtitleQueueSnapshot> {
  if (skipBuildTimeQuery()) return { items: [], total: 0, asOf: new Date(0).toISOString() };
  const native = getNativeWebStore(createD1SubtitleCatalogStore);
  if (native) return native.queue();
  // Window count makes the truncation explicit without an unbounded result.
  // Queue order follows the runner's newest-ended-first selection. This table
  // is job activity, not a heartbeat: an empty table cannot prove runner health.
  const rows = await getDb().execute(sql`
    select stream.platform, stream.platform_video_id as "videoId", left(stream.title, 180) as title,
      stream.thumbnail_url as "thumbnailUrl", channel.slug, channel.display_name as "channelName",
      channel.accent_color as accent, j.stage, j.pct, j.updated_at as "updatedAt",
      count(*) over()::int as total
    from subtitle_job_status j
    join stream on stream.platform::text = j.platform and stream.platform_video_id = j.platform_video_id
    join channel on channel.id = stream.channel_id
    where ${visibleArchiveStream} and stream.status = 'ended'
      and j.updated_at > now() - interval '2 days'
      and not exists (select 1 from subtitle_track st where st.platform = j.platform and st.platform_video_id = j.platform_video_id)
    order by (j.stage <> 'queued' and j.updated_at > now() - interval '45 minutes') desc,
      stream.actual_end_at desc nulls last, stream.id
    limit ${SUBTITLE_QUEUE_LIMIT}`);
  const items: SubtitleQueueItem[] = rows.map((r) => ({
    platform: r.platform === 'twitch' ? 'twitch' : 'youtube', videoId: String(r.videoId),
    title: String(r.title), thumbnailUrl: r.thumbnailUrl == null ? null : String(r.thumbnailUrl),
    slug: String(r.slug), channelName: String(r.channelName), accent: r.accent == null ? null : String(r.accent),
    stage: String(r.stage), pct: r.pct == null ? null : Number(r.pct), updatedAt: new Date(String(r.updatedAt)).toISOString(),
  }));
  return { items, total: Number(rows[0]?.total ?? 0), asOf: new Date().toISOString() };
}
