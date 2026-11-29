-- Watch history + resume for signed-in viewers.
--
-- One row per (user, stream). Deliberately a *progress* row rather than an
-- append-only event log like `listening_event`: the watch page heartbeats
-- every 30s while playing, which an event log would turn into ~120 rows per
-- hour per viewer. This project has already had two Supabase egress incidents
-- (see the pg_type and classify-sweep rounds), so the write path upserts a
-- single row and the table stays bounded at streams-actually-watched.
--
-- position_seconds is the resume point and stays NULL for live streams —
-- there is no position to return to on a broadcast the viewer cannot seek
-- back through. `stream_note` makes the same call for its own position column.
--
-- max_position_seconds is a high-water mark so re-opening the first minute of
-- a finished archive does not un-finish it in the UI.
--
-- duration_seconds is reported by the player rather than derived: `stream` has
-- no duration column, and actual_end_at - actual_start_at overstates a VOD's
-- playable length (it counts the pre-stream waiting screen and any gap before
-- the archive is cut).
--
-- NOTE: this repo's migration tracking is known-broken, so this file is
-- applied to production MANUALLY via the Supabase MCP, not via `pnpm db
-- migrate`. Committed here for schema parity.

CREATE TABLE IF NOT EXISTS stream_watch_progress (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL REFERENCES user_profile(id) ON DELETE CASCADE,
  stream_id             uuid NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  position_seconds      integer,
  max_position_seconds  integer,
  duration_seconds      integer,
  first_watched_at      timestamptz NOT NULL DEFAULT now(),
  last_watched_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stream_watch_progress_position_nonneg_check
    CHECK (position_seconds IS NULL OR position_seconds >= 0),
  CONSTRAINT stream_watch_progress_max_position_nonneg_check
    CHECK (max_position_seconds IS NULL OR max_position_seconds >= 0),
  CONSTRAINT stream_watch_progress_duration_positive_check
    CHECK (duration_seconds IS NULL OR duration_seconds > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS stream_watch_progress_unique
  ON stream_watch_progress (user_id, stream_id);

-- The /history page's only read: this user's rows, newest first.
CREATE INDEX IF NOT EXISTS stream_watch_progress_user_recent_idx
  ON stream_watch_progress (user_id, last_watched_at DESC);

COMMENT ON TABLE stream_watch_progress IS
  'Per-user watch history and resume position; one row per (user, stream), upserted by the watch-page heartbeat.';

-- Same deny-all posture as every other table here (see 0002, 0030, 0039):
-- server-side Drizzle connects as `postgres` (rolbypassrls), and the browser
-- only ever reaches this data through our Route Handler / Server Actions. RLS
-- on with no policies closes PostgREST to anon+authenticated. This table holds
-- viewing behaviour, so leaving it open to the anon key that ships in every
-- page bundle would be a straightforward privacy leak.
ALTER TABLE public.stream_watch_progress ENABLE ROW LEVEL SECURITY;
