import type { NativeWebBinding } from '@/lib/db/native-web-context';
import { createNativePublicRead } from '@/lib/db/d1-public-read';
import { nativeVisibleArchiveWhere, nativeArchiveWhere, nativeStreamJoins, nativeStreamCardProjection, nativeStreamDurationMicros, nativeArchiveFilterConditions, nativeStreamCard, nativeArchiveFacetStatement, summarizeNativeArchiveFacets } from '@/lib/streams/d1-read-store';
import type { ArchiveFilterState } from '@/lib/streams/archive-filters';
import type { SubtitleCategory } from './catalog';
import type { SubtitleQueueItem, SubtitleQueueSnapshot } from './catalog-model';

type Row = Record<string, string | number | null>;
const publishedAt = '(SELECT max(st.updated_at) FROM public__subtitle_track st WHERE st.platform=s.platform AND st.platform_video_id=s.platform_video_id)';
// Members-only archives are left out: the track endpoint refuses them, so a card here would open a page with no subtitles.
// nativeArchiveFacetStatement(true) applies the same filter, so the facet counts match this list.
const base = `${nativeArchiveWhere} AND s.is_members_only=0 AND EXISTS(SELECT 1 FROM public__subtitle_track st WHERE st.platform=s.platform AND st.platform_video_id=s.platform_video_id)`;
const chat = "coalesce(k.stream_type,s.topic_slug,'') IN('chat','freechat')";
const ago = (offset: string) => `(strftime('%Y-%m-%dT%H:%M:%f','now','${offset}')||'000Z')`;

/** Metadata only: no catalog query selects, decodes or transfers cue payloads. */
export function createD1SubtitleCatalogStore(binding: NativeWebBinding) {
  const read = createNativePublicRead(binding);
  return {
    async facets() {
      return summarizeNativeArchiveFacets(await read<Parameters<typeof summarizeNativeArchiveFacets>[0][number]>(nativeArchiveFacetStatement(true), [], 100000));
    },
    async stats() {
      const rows = await read<{ hours: number; members: number; recent: number; chat: number; other: number }>(`SELECT
        CAST(round(coalesce(sum(max(0,coalesce(${nativeStreamDurationMicros},0))),0)/3600000000.0) AS INTEGER) AS hours,
        count(DISTINCT c.id) AS members,count(*)FILTER(WHERE ${publishedAt}>=${ago('-7 days')}) AS recent,
        count(*)FILTER(WHERE ${chat}) AS chat,count(*)FILTER(WHERE NOT(${chat})) AS other
        ${nativeStreamJoins} WHERE ${base}`, [], 1);
      return rows[0] ?? { hours: 0, members: 0, recent: 0, chat: 0, other: 0 };
    },
    async archive(filters: ArchiveFilterState, type: SubtitleCategory) {
      const params: (string | number | null)[] = [], conditions = [base, ...nativeArchiveFilterConditions(filters, params)];
      if (type !== 'all') conditions.push(type === 'chat' ? chat : `NOT(${chat})`);
      const where = conditions.join(' AND ');
      const counts = await read<{ n: number }>(`SELECT count(*) AS n ${nativeStreamJoins} WHERE ${where}`, params, 1);
      const total = Number(counts[0]?.n ?? 0), page = Math.max(1, Math.min(filters.page, Math.ceil(total / 24)));
      const order = filters.sort === 'old' ? `${publishedAt} ASC` : filters.sort === 'long' ? `${nativeStreamDurationMicros} DESC NULLS LAST` : `${publishedAt} DESC`;
      const rows = await read<Row>(`SELECT ${nativeStreamCardProjection},${publishedAt} AS publishedAt ${nativeStreamJoins} WHERE ${where} ORDER BY ${order},s.id ASC LIMIT 24 OFFSET ?`, [...params, (page - 1) * 24], 24);
      return { rows: rows.map(row => ({ ...nativeStreamCard(row), publishedAt: new Date(String(row.publishedAt)).toISOString() })), total, page };
    },
    async queue(): Promise<SubtitleQueueSnapshot> {
      const rows = await read<Row>(`SELECT s.platform,s.platform_video_id AS videoId,substr(s.title,1,180) AS title,
        s.thumbnail_url AS thumbnailUrl,c.slug,c.display_name AS channelName,c.accent_color AS accent,
        j.stage,j.pct,j.updated_at AS updatedAt,count(*)OVER() AS total
        FROM public__subtitle_job_status j CROSS JOIN public__stream s ON s.platform=j.platform AND s.platform_video_id=j.platform_video_id
        JOIN public__channel c ON c.id=s.channel_id
        WHERE ${nativeVisibleArchiveWhere} AND s.status='ended' AND j.updated_at>${ago('-2 days')}
        AND NOT EXISTS(SELECT 1 FROM public__subtitle_track st WHERE st.platform=j.platform AND st.platform_video_id=j.platform_video_id)
        ORDER BY(j.stage NOT IN('queued','waiting') AND j.updated_at>${ago('-45 minutes')}) DESC,j.stage='waiting',s.actual_end_at DESC NULLS LAST,s.id LIMIT 12`, [], 12);
      const items: SubtitleQueueItem[] = rows.map(r => ({
        platform: r.platform === 'twitch' ? 'twitch' : 'youtube', videoId: String(r.videoId), title: String(r.title),
        thumbnailUrl: r.thumbnailUrl == null ? null : String(r.thumbnailUrl), slug: String(r.slug), channelName: String(r.channelName),
        accent: r.accent == null ? null : String(r.accent), stage: String(r.stage), pct: r.pct == null ? null : Number(r.pct),
        updatedAt: new Date(String(r.updatedAt)).toISOString(),
      }));
      return { items, total: Number(rows[0]?.total ?? 0), asOf: new Date().toISOString() };
    },
  };
}
