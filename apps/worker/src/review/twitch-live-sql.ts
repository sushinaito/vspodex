// Fixed statement shared with Cursor prompts; automation-twitch-live.test.mjs checks exact parity.
export const twitchLiveUpsertSql = String.raw`-- One verified current Twitch broadcast; not a migration or a background job.
-- Bind $1 as JSON using the fields below. Run inside the reviewer's existing
-- short transaction (including batch ownership when applicable).
WITH evidence AS (
  SELECT * FROM jsonb_to_record($1::jsonb) AS e(
    host_id uuid, external_id uuid, broadcaster_id text, handle text,
    broadcast_id text, started_at timestamptz, observed_at timestamptz,
    expected_updated_at timestamptz, title text, thumbnail_url text
  )
), eligible AS (
  SELECT e.* FROM evidence e
  JOIN external_streamer person ON person.id=e.external_id
  JOIN stream host ON host.id=e.host_id
  JOIN channel owner ON owner.id=host.channel_id
  WHERE person.review_status='approved'
    AND NOT host.is_hidden AND host.status IN ('live','scheduled')
    AND owner.is_active AND owner.review_status='approved'
    AND EXISTS (SELECT 1 FROM stream_collaborator chip
      WHERE chip.stream_id=host.id AND chip.external_streamer_id=person.id)
    AND ((person.platform='twitch' AND person.platform_channel_id=e.broadcaster_id
          AND lower(person.platform_handle)=lower(e.handle))
      OR (person.secondary_platform='twitch' AND person.secondary_channel_id=e.broadcaster_id
          AND lower(person.secondary_handle)=lower(e.handle)))
    AND e.broadcast_id ~ '^[0-9]{1,32}$' AND e.broadcaster_id ~ '^[0-9]{1,32}$'
    AND e.handle ~ '^[A-Za-z0-9_]{1,25}$'
    AND e.observed_at BETWEEN now()-interval '5 minutes' AND now()
    AND e.started_at<=e.observed_at AND e.started_at+interval '36 hours'>now()
    AND (e.expected_updated_at IS NULL OR EXISTS (
      SELECT 1 FROM external_stream target WHERE target.platform='twitch'
        AND target.platform_video_id=e.broadcast_id
        AND target.updated_at=e.expected_updated_at))
    -- A usable live page for this broadcast (including a worker-matched VOD)
    -- already supplies channel playback. Do not mint its broadcast-ID twin.
    AND NOT EXISTS (SELECT 1 FROM external_stream ready
      WHERE ready.external_streamer_id=e.external_id AND ready.platform='twitch'
        AND ready.status='live' AND ready.expires_at>now()
        AND ready.actual_start_at>=e.started_at)
    -- A more recent observation may have ended or replaced the broadcast.
    AND NOT EXISTS (SELECT 1 FROM external_stream newer
      WHERE newer.external_streamer_id=e.external_id AND newer.platform='twitch'
        AND newer.last_polled_at>e.observed_at)
)
INSERT INTO external_stream AS current (
  external_streamer_id,platform,platform_video_id,title,thumbnail_url,status,
  actual_start_at,actual_end_at,detected_via_stream_id,expires_at,last_polled_at
)
SELECT external_id,'twitch',broadcast_id,left(title,512),left(thumbnail_url,2048),'live',
  started_at,NULL,host_id,started_at+interval '36 hours',observed_at
FROM eligible
ON CONFLICT (platform,platform_video_id) DO UPDATE SET
  status='live',actual_start_at=EXCLUDED.actual_start_at,actual_end_at=NULL,
  expires_at=EXCLUDED.expires_at,last_polled_at=EXCLUDED.last_polled_at,
  updated_at=now()
WHERE current.external_streamer_id=EXCLUDED.external_streamer_id
  AND current.updated_at=(SELECT expected_updated_at FROM evidence)
  AND (current.last_polled_at IS NULL OR current.last_polled_at<=EXCLUDED.last_polled_at)
  AND (current.actual_start_at IS NULL OR current.actual_start_at=EXCLUDED.actual_start_at)
RETURNING id,platform_video_id,status;`;
