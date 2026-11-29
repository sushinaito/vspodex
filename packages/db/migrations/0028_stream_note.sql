-- User-authored notes / bookmarks on a stream. Each row is a short
-- annotation a viewer wrote while watching, optionally pinned to a
-- playback position (seconds from the start of the video). For live
-- streams the position is NULL — only the wall-clock `created_at`
-- is meaningful, since the viewer can't seek back to a live timestamp
-- from inside the embed.
--
-- Scoped to (user_id, stream_id): two viewers watching the same stream
-- each see their own notebook. No sharing layer yet.

CREATE TABLE IF NOT EXISTS stream_note (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES user_profile(id) ON DELETE cascade,
  stream_id uuid NOT NULL REFERENCES stream(id) ON DELETE cascade,
  position_seconds integer,
  body text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT stream_note_body_not_empty_check CHECK (length(trim(body)) > 0),
  CONSTRAINT stream_note_body_length_check CHECK (length(body) <= 2000),
  CONSTRAINT stream_note_position_nonneg_check CHECK (position_seconds IS NULL OR position_seconds >= 0)
);

-- Panel reads all notes for (user, stream) sorted by created_at desc.
CREATE INDEX IF NOT EXISTS stream_note_user_stream_created_idx
  ON stream_note (user_id, stream_id, created_at DESC);
