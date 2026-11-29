import { COLLAB_EVENT_MAX_CHANNELS, CO_BROADCAST_WINDOW_SECONDS, orgChannelSlugSqlList } from '@tsukimi/db';
import { createNativePublicRead, nativePublicIdentity, nativeVisibleStreamWhere, type PublicReadBinding } from '@/lib/db/d1-public-read';
import type { EventParticipationReadStore, EventParticipationRow } from './participation-store';

// Imported timestamps use canonical UTC text with six fractional digits.
const micros = (v: string) => `(unixepoch(substr(${v},1,19))*1000000+CAST(substr(${v},21,6) AS INTEGER))`;

export function createD1EventParticipationReadStore(binding: PublicReadBinding): EventParticipationReadStore {
  const read = createNativePublicRead(binding);
  return { async rows(streamId) {
    streamId = nativePublicIdentity(streamId);
    return read<EventParticipationRow>(`
      WITH self AS (
        SELECT ses.event_id,s.channel_id,coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at) AS anchor_at
        FROM public__stream_event_stream ses JOIN public__stream s ON s.id=ses.stream_id WHERE ses.stream_id=?1
      ), ev AS MATERIALIZED (
        SELECT e.id,e.slug,e.title,(SELECT count(DISTINCT s_sz.channel_id)
          FROM public__stream_event_stream ses_sz JOIN public__stream s_sz ON s_sz.id=ses_sz.stream_id
          WHERE ses_sz.event_id=e.id) AS total_channels
        FROM public__stream_event e JOIN self ON self.event_id=e.id
      ), ranked AS (
        SELECT ev.slug AS eventSlug,ev.title AS eventTitle,ev.total_channels AS totalChannels,
          cco.id AS channelId,cco.slug AS channelSlug,cco.display_name AS channelDisplayName,
          cco.avatar_url AS channelAvatarUrl,s_co.platform AS platform,s_co.platform_video_id AS platformVideoId,s_co.status AS status,
          row_number() OVER(PARTITION BY cco.id ORDER BY (s_co.status='live') DESC,s_co.actual_start_at DESC NULLS LAST) AS rn
        FROM ev JOIN self ON true
        JOIN public__stream_event_stream ses_co ON ses_co.event_id=ev.id
        JOIN public__stream s_co ON s_co.id=ses_co.stream_id AND s_co.id<>?1
        JOIN public__channel cco ON cco.id=s_co.channel_id
        WHERE ev.total_channels>?2 AND s_co.channel_id<>self.channel_id
          AND ${nativeVisibleStreamWhere('s_co', 'cco')} AND cco.slug NOT IN ${orgChannelSlugSqlList()}
          AND s_co.status IN('live','scheduled')
          AND abs(${micros('coalesce(s_co.actual_start_at,s_co.scheduled_start_at,s_co.created_at)')}-${micros('self.anchor_at')})<=?3
      ) SELECT eventSlug,eventTitle,totalChannels,channelSlug,channelDisplayName,channelAvatarUrl,platform,platformVideoId,status
        FROM ranked WHERE rn=1 ORDER BY (status='live') DESC,channelId LIMIT 30
    `, [streamId, COLLAB_EVENT_MAX_CHANNELS, CO_BROADCAST_WINDOW_SECONDS * 1000000], 30);
  } };
}
