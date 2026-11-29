import {
  CO_BROADCAST_WINDOW_SECONDS,
  getDb,
  sql,
  eventChannelCountSql,
  coParticipationEventSql,
  visibleStreamWhere,
  orgChannelSlugSqlList,
} from '@tsukimi/db';

import type { EventParticipationReadStore } from './participation-store';

export function createPostgresEventParticipationReadStore(): EventParticipationReadStore {
  return { async rows(streamId) {
  const db = getDb();
  const rows = (await db.execute(sql`
    WITH self AS (
      SELECT ses.event_id,
             s.channel_id,
             COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at) AS anchor_at
      FROM stream_event_stream ses
      JOIN stream s ON s.id = ses.stream_id
      WHERE ses.stream_id = ${streamId}::uuid
    ),
    ev AS (
      SELECT e.id, e.slug, e.title,
             ${eventChannelCountSql(sql`e.id`)} AS total_channels
      FROM stream_event e
      JOIN self ON self.event_id = e.id
    )
    SELECT DISTINCT ON (cco.id)
      ev.slug              AS "eventSlug",
      ev.title             AS "eventTitle",
      ev.total_channels    AS "totalChannels",
      cco.slug             AS "channelSlug",
      cco.display_name     AS "channelDisplayName",
      cco.avatar_url       AS "channelAvatarUrl",
      s_co.platform        AS "platform",
      s_co.platform_video_id AS "platformVideoId",
      s_co.status          AS "status"
    FROM ev
    JOIN self ON true
    JOIN stream_event_stream ses_co ON ses_co.event_id = ev.id
    JOIN stream s_co ON s_co.id = ses_co.stream_id AND s_co.id != ${streamId}::uuid
    JOIN channel cco ON cco.id = s_co.channel_id
    WHERE ${coParticipationEventSql(sql`ev.total_channels`)}
      AND s_co.channel_id != self.channel_id
      AND ${sql.raw(visibleStreamWhere('s_co', 'cco'))}
      AND cco.slug NOT IN ${sql.raw(orgChannelSlugSqlList())}
      AND s_co.status IN ('live', 'scheduled')
      AND ABS(EXTRACT(EPOCH FROM (
        COALESCE(s_co.actual_start_at, s_co.scheduled_start_at, s_co.created_at) - self.anchor_at
      ))) <= ${CO_BROADCAST_WINDOW_SECONDS}
    ORDER BY cco.id, (s_co.status = 'live') DESC, s_co.actual_start_at DESC NULLS LAST
  `)) as Array<{
    eventSlug: string;
    eventTitle: string;
    totalChannels: number | string;
    channelSlug: string;
    channelDisplayName: string;
    channelAvatarUrl: string | null;
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    status: 'live' | 'scheduled' | 'ended';
  }>;

    return rows;
  } };
}
