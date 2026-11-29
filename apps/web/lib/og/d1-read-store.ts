import { createNativePublicRead, nativeVisibleStreamWhere, type PublicReadBinding } from '@/lib/db/d1-public-read';
import type { OgReadStore } from './read-store';

export function createD1OgReadStore(binding: PublicReadBinding): OgReadStore {
  const read = createNativePublicRead(binding);
  return { async thumbnail(platform, videoId) {
    if (!['youtube', 'twitch'].includes(platform) || typeof videoId !== 'string' || videoId.includes('\0')) throw Error('Invalid social-thumbnail input');
    const rows = await read<{ thumbnailUrl: string | null }>(`
      SELECT candidates.thumbnail_url AS thumbnailUrl FROM (
        SELECT s.thumbnail_url,0 AS priority FROM public__stream s JOIN public__channel c ON c.id=s.channel_id
        WHERE s.platform=?1 AND s.platform_video_id=?2 AND ${nativeVisibleStreamWhere('s', 'c')}
        UNION ALL
        SELECT es.thumbnail_url,1 AS priority FROM public__external_stream es
          JOIN public__external_streamer x ON x.id=es.external_streamer_id
        WHERE es.platform=?1 AND es.platform_video_id=?2
          AND es.expires_at>(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z') AND x.review_status='approved'
        UNION ALL
        SELECT v.thumbnail_url,2 AS priority FROM public__clip_video v JOIN public__clip_channel c ON c.id=v.clip_channel_id
        WHERE ?1='youtube' AND v.platform IN('youtube','twitch') AND v.platform_video_id=?2
          AND v.status='visible' AND c.review_status='approved'
      ) candidates ORDER BY priority LIMIT 1
    `, [platform, videoId], 1);
    return rows[0]?.thumbnailUrl ?? null;
  } };
}
