-- LLM-backed stream classification (post-ingest enrichment pass).
--
-- Two sidecar tables populated by `tsukimi-worker classify-streams` and by
-- the small per-tick classify call in the poll loop. Sidecar (vs. extending
-- `stream` directly) so:
--   - The regex classifier in topic.ts remains the sole writer of
--     stream.topic_slug.
--   - Re-classification is idempotent (insert ... on conflict do nothing).
--   - Backfilling/dropping classification doesn't touch the streams table.
--
-- pg_trgm is already enabled (migration 0002_rls_and_extensions.sql); the
-- collaborator linker uses similarity() against channel.display_name + aliases.

CREATE TABLE IF NOT EXISTS stream_classification (
  stream_id            uuid PRIMARY KEY REFERENCES stream(id) ON DELETE CASCADE,
  stream_type          text NOT NULL,
  game_canonical       text,
  resolved_topic_slug  text,
  confidence           real NOT NULL,
  model                text NOT NULL,
  raw_json             jsonb NOT NULL,
  classified_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stream_classification_confidence_check
    CHECK (confidence BETWEEN 0 AND 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_classification_classified_at_idx
  ON stream_classification (classified_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS stream_collaborator (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream_id           uuid NOT NULL REFERENCES stream(id) ON DELETE CASCADE,
  raw_name            text NOT NULL,
  matched_channel_id  uuid REFERENCES channel(id) ON DELETE SET NULL,
  match_score         real,
  confidence          real NOT NULL,
  review_status       review_status NOT NULL DEFAULT 'pending',
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stream_collaborator_confidence_check
    CHECK (confidence BETWEEN 0 AND 1),
  CONSTRAINT stream_collaborator_match_score_check
    CHECK (match_score IS NULL OR (match_score BETWEEN 0 AND 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS stream_collaborator_stream_raw_unique
  ON stream_collaborator (stream_id, raw_name);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_collaborator_stream_idx
  ON stream_collaborator (stream_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_collaborator_pending_idx
  ON stream_collaborator (created_at DESC)
  WHERE review_status = 'pending';
