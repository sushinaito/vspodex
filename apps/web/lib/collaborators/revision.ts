import { sql } from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';

/** Compact change signal in the already-polled status query. Never hash
 * viewer counts/updated_at: those change on every provider poll. All relation
 * projections are bounded; text stays in PostgreSQL and only an MD5 leaves it.
 * The ordinary refresh remains the fallback for changes outside this signal. */
export function collaboratorRevisionSql(hostId: SQL) {
  return sql`(SELECT md5(jsonb_build_array(
    (SELECT jsonb_agg(row_to_json(chips) ORDER BY chips.id) FROM (
      SELECT sc.id, sc.raw_name, sc.review_status, sc.matched_channel_id, sc.external_streamer_id,
        es.review_status AS external_review,
        (SELECT jsonb_agg(row_to_json(povs) ORDER BY povs.id) FROM (
          SELECT x.id, x.status, x.platform_video_id, x.actual_start_at, x.scheduled_start_at,
            (x.expires_at>now()) AS unexpired
          FROM external_stream x WHERE x.external_streamer_id=sc.external_streamer_id
          ORDER BY x.created_at DESC, x.id LIMIT 8
        ) povs) AS external_povs,
        (SELECT jsonb_agg(row_to_json(povs) ORDER BY povs.id) FROM (
          SELECT p.id, p.status, p.is_hidden, p.actual_start_at, p.scheduled_start_at
          FROM stream p WHERE sc.matched_channel_id IS NOT NULL
            AND p.channel_id=sc.matched_channel_id AND p.status IN ('live','scheduled')
          ORDER BY (p.status='live') DESC, p.actual_start_at DESC NULLS LAST, p.id LIMIT 8
        ) povs) AS roster_povs
      FROM stream_collaborator sc
      LEFT JOIN external_streamer es ON es.id=sc.external_streamer_id
      WHERE sc.stream_id=${hostId} ORDER BY sc.created_at, sc.id LIMIT 24
    ) chips),
    (SELECT jsonb_agg(row_to_json(members) ORDER BY members.stream_id) FROM (
      SELECT m.event_id, m.stream_id, p.status, p.is_hidden
      FROM stream_event_stream m JOIN stream p ON p.id=m.stream_id
      WHERE m.event_id=(SELECT h.event_id FROM stream_event_stream h WHERE h.stream_id=${hostId} LIMIT 1)
      LIMIT 32
    ) members),
    EXISTS(SELECT 1 FROM stream_classification c WHERE c.stream_id=${hostId})
  )::text))`;
}
