-- external_stream — temporary watch-page records for approved external
-- (non-roster) channels detected in a host VSPO stream's description.
--
-- Lifecycle:
--   1. The classifier finds an approved `external_streamer` URL/handle in a
--      host stream's description (apps/worker/src/cli/classify-streams.ts).
--   2. apps/worker/src/lib/external-stream-fetch.ts runs ONE
--      youtubeAdapter.fetchChannelSnapshot() for the external channel and
--      upserts the current live/upcoming video here. The channel is NEVER
--      added to the regular poll loop — we don't track ongoing status.
--   3. The Next.js watch page (/watch/[platform]/[videoId]) falls back to
--      this table when no `stream` row matches the video id, rendering a
--      temporary watch page with the YouTube embed + the external talent's
--      identity, then 404s once `expires_at` has passed.
--
-- expires_at is set on insert:
--   - actual_end_at present → end + 24h          (post-stream grace)
--   - actual_start_at present → start + 36h      (handles long streams)
--   - else                  → scheduled + 36h    (or now()+36h fallback)
-- A nightly cleanup hard-deletes rows where expires_at < now() - 7d.

CREATE TABLE IF NOT EXISTS external_stream (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_streamer_id     uuid NOT NULL REFERENCES external_streamer(id) ON DELETE CASCADE,
  platform                 platform NOT NULL,
  platform_video_id        text NOT NULL,
  title                    text,
  description              text,
  thumbnail_url            text,
  status                   stream_status NOT NULL DEFAULT 'scheduled',
  scheduled_start_at       timestamptz,
  actual_start_at          timestamptz,
  actual_end_at            timestamptz,
  -- Host VSPO stream that triggered the snapshot. ON DELETE SET NULL keeps
  -- the temp watch page alive even if the host stream is later hidden.
  detected_via_stream_id   uuid REFERENCES stream(id) ON DELETE SET NULL,
  expires_at               timestamptz NOT NULL,
  -- Stamped once on the single poll; never refreshed.
  last_polled_at           timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS external_stream_platform_video_unique
  ON external_stream (platform, platform_video_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS external_stream_streamer_idx
  ON external_stream (external_streamer_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS external_stream_expires_idx
  ON external_stream (expires_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS external_stream_status_idx
  ON external_stream (status, expires_at);
--> statement-breakpoint
ALTER TABLE external_stream ENABLE ROW LEVEL SECURITY;
