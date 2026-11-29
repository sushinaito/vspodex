-- Listening history (F8). One row per play start so the `/playlist` Music
-- tab can render a "Recently played" rail that survives across devices.
--
-- user_id is intentionally NOT a foreign key — matches the convention used
-- by other recent tables (external_streamer, etc.) and keeps the table
-- writable even if the profile row is mid-creation. song_id /
-- performance_id are nullable so we can record raw plays from the
-- unsigned-in / orphan path (LocalMusicPlayer trackKey of
-- "<videoId>+<startSec>") without forcing a catalog match first.
--
-- Dedup is handled in application code via a 5-minute debounce on
-- (user, songId|performanceId|trackKey) rather than a DB constraint. A
-- partial unique index using date_trunc requires a generated column or an
-- expression-based unique, both of which have rough edges with drizzle-kit
-- and would block legitimate re-listens just outside the window. The
-- debounce is simpler and tunable without a migration.

CREATE TABLE IF NOT EXISTS listening_event (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL,
  song_id         uuid,
  performance_id  uuid,
  track_key       text,
  played_at       timestamptz NOT NULL DEFAULT now(),
  duration_ms     integer
);
--> statement-breakpoint
-- Recently-played query: WHERE user_id = $1 ORDER BY played_at DESC LIMIT 20
CREATE INDEX IF NOT EXISTS listening_event_user_played_idx
  ON listening_event (user_id, played_at DESC);
--> statement-breakpoint
-- Debounce lookup: "did this user already log this performance in the last 5min?"
CREATE INDEX IF NOT EXISTS listening_event_user_performance_idx
  ON listening_event (user_id, performance_id);
--> statement-breakpoint
ALTER TABLE listening_event ENABLE ROW LEVEL SECURITY;
