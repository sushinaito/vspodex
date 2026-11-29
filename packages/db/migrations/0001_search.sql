-- M8: Full-text search support via pg_trgm.
-- Idempotent — safe to re-run.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Channel name search.
CREATE INDEX IF NOT EXISTS channel_display_name_trgm_idx
  ON channel USING gin (display_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS channel_slug_trgm_idx
  ON channel USING gin (slug gin_trgm_ops);

-- Stream title search.
CREATE INDEX IF NOT EXISTS stream_title_trgm_idx
  ON stream USING gin (title gin_trgm_ops);
