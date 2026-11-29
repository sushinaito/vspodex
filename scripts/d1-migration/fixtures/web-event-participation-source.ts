/**
 * Read-side query for stream_event participation: the neutral "also live in
 * this event" badge the watch page shows for large events (tournaments,
 * shared servers) whose co-participants are deliberately excluded from the
 * "feat." collaborator chips.
 */
// Co-broadcast window shared with the collaborator-chip queries — one
// tunable so event participation and chip partner links cannot disagree.
import {
  CO_BROADCAST_WINDOW_SECONDS,
  getDb,
  sql,
  eventChannelCountSql,
  coParticipationEventSql,
  visibleStreamWhere,
  orgChannelSlugSqlList,
} from '@tsukimi/db';
import { readPublicData } from '@/lib/cache/public-read-cache';

interface EventParticipant {
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  status: 'live' | 'scheduled' | 'ended';
}

interface StreamEventParticipation {
  eventSlug: string;
  eventTitle: string;
  /** Distinct participant channels across the whole event. */
  totalChannels: number;
  /** Concurrent (±6h) co-participants, live first, one row per channel. */
  participants: EventParticipant[];
}

/**
 * Co-participation affordance for the watch page. Returns non-null ONLY when
 * this stream belongs to a LARGE event (> COLLAB_EVENT_MAX_CHANNELS distinct
 * channels) — a tournament or shared server where co-members are NOT
 * necessarily collaborators (they may be on opposing teams). Those events are
 * deliberately excluded from the "feat." collaborator chips
 * (getStreamCollaborators Source B) and surfaced here instead, as a neutral
 * "also live in this event" badge that makes no teammate claim.
 *
 * A stream belongs to at most one event (stream_event_stream PK), so a stream
 * is either chip-eligible (small event) or badge-eligible (large event),
 * never both — the two surfaces can't double-count.
 */
export async function getStreamEventParticipation(
  streamId: string,
): Promise<StreamEventParticipation | null> {
  return readPublicData('event-participation', [streamId], () => fetchStreamEventParticipation(streamId));
}

async function fetchStreamEventParticipation(streamId: string): Promise<StreamEventParticipation | null> {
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

  if (rows.length === 0) return null;
  const first = rows[0]!;
  // Live participants first for display; cap so a 30-POV event doesn't run off
  // the row (the badge links out to the full event page for the rest).
  const participants: EventParticipant[] = rows
    .map((r) => ({
      channelSlug: r.channelSlug,
      channelDisplayName: r.channelDisplayName,
      channelAvatarUrl: r.channelAvatarUrl,
      platform: r.platform,
      platformVideoId: r.platformVideoId,
      status: r.status,
    }))
    .sort((a, b) => (a.status === 'live' ? 0 : 1) - (b.status === 'live' ? 0 : 1))
    .slice(0, 30);

  return {
    eventSlug: first.eventSlug,
    eventTitle: first.eventTitle,
    totalChannels: Number(first.totalChannels),
    participants,
  };
}
