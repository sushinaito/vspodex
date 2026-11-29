import { getDb, sql, visibleStreamWhere, visibleClip, type Platform } from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';

/** Social cards need one URL, not watch descriptions, classification or hosts.
 * Keep roster precedence even when its thumbnail is null, and apply the same
 * moderation/expiry gates as the two watch lookups. The image response itself
 * retains its existing CDN cache; this adds no durable query-cache entries.
 */
export async function getStreamPreviewThumbnail(platform: Platform, videoId: string) {
  if (skipBuildTimeQuery()) return null;
  const rows = await getDb().execute<{ thumbnailUrl: string | null }>(sql`
    SELECT candidates.thumbnail_url AS "thumbnailUrl"
    FROM (
      SELECT s.thumbnail_url, 0 AS priority
      FROM stream s JOIN channel c ON c.id = s.channel_id
      WHERE s.platform = ${platform} AND s.platform_video_id = ${videoId}
        AND ${sql.raw(visibleStreamWhere('s', 'c'))}
      UNION ALL
      SELECT es.thumbnail_url, 1 AS priority
      FROM external_stream es
      JOIN external_streamer x ON x.id = es.external_streamer_id
      WHERE es.platform = ${platform} AND es.platform_video_id = ${videoId}
        AND es.expires_at > now() AND x.review_status = 'approved'
      UNION ALL
      SELECT clip_video.thumbnail_url, 2 AS priority
      FROM clip_video JOIN clip_channel ON clip_channel.id = clip_video.clip_channel_id
      WHERE ${platform} = 'youtube' AND clip_video.platform_video_id = ${videoId}
        AND ${visibleClip}
    ) candidates
    ORDER BY candidates.priority
    LIMIT 1
  `);
  return rows[0]?.thumbnailUrl ?? null;
}
