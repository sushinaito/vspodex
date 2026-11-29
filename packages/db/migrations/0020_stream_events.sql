-- Stream events (collab grouping). Two new tables:
--
--   stream_event         — one row per detected event (tournament/organized collab).
--   stream_event_stream  — junction table; a stream belongs to AT MOST one event.
--
-- Detection runs after the existing stream_classification pass. Two methods:
--
--   1. hashtag        — title contains a non-generic hashtag shared with ≥2
--                       streams from DIFFERENT channels within a 24h window.
--   2. collab_overlap — two live streams share ≥2 verified collaborator channels.
--
-- See packages/db/src/schema.ts for the canonical column comments.

CREATE TABLE IF NOT EXISTS stream_event (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              text NOT NULL UNIQUE,
  title             text NOT NULL,
  event_tag         text,
  detection_method  text NOT NULL,
  starts_at         timestamptz,
  ends_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stream_event_detection_method_check
    CHECK (detection_method IN ('hashtag', 'collab_overlap'))
);
--> statement-breakpoint
-- Partial unique: hashtag-method events are uniquely identified by event_tag,
-- collab_overlap events have NULL event_tag and shouldn't collide.
CREATE UNIQUE INDEX IF NOT EXISTS stream_event_event_tag_unique
  ON stream_event (event_tag)
  WHERE event_tag IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_event_active_idx
  ON stream_event (updated_at DESC)
  WHERE ends_at IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS stream_event_stream (
  -- PK on stream_id enforces "a stream belongs to AT MOST one event".
  stream_id     uuid PRIMARY KEY REFERENCES stream(id) ON DELETE CASCADE,
  event_id      uuid NOT NULL REFERENCES stream_event(id) ON DELETE CASCADE,
  added_reason  text,
  added_at      timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_event_stream_event_idx
  ON stream_event_stream (event_id);
