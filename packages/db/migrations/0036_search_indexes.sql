-- Search coverage for clips, clippers, and classification.
--
-- 0001_search.sql added trigram indexes for the two things /search could
-- match at the time: channel.display_name / channel.slug and stream.title.
-- Search now also reaches clip titles, clipper names, and the LLM's
-- free-form game names — none of which had an index, so each one was a
-- sequential scan of its table (37k clip_video rows, 20k
-- stream_classification rows) on every keystroke-adjacent request.
--
-- pg_trgm lives in the `extensions` schema (moved there by
-- 0002_rls_and_extensions.sql), so `gin_trgm_ops` resolves via search_path
-- the same way the existing indexes do.

-- Clip titles: the primary clip-search path.
CREATE INDEX IF NOT EXISTS clip_video_title_trgm_idx
  ON clip_video USING gin (title gin_trgm_ops);

-- Clipper names: small table (243 rows today) but it is joined into the clip
-- query, and the clippers section matches it directly.
CREATE INDEX IF NOT EXISTS clip_channel_display_name_trgm_idx
  ON clip_channel USING gin (display_name gin_trgm_ops);

-- Free-form LLM game names ("Stardew Valley", "Monster Hunter Wilds"). Feeds
-- both the category-suggestion aggregate and the classification arm of the
-- stream match.
CREATE INDEX IF NOT EXISTS stream_classification_game_canonical_trgm_idx
  ON stream_classification USING gin (game_canonical gin_trgm_ops)
  WHERE game_canonical IS NOT NULL;

-- Category browse and the search category filter both select by stream type.
-- 1,646 chat rows out of 19,679 — selective enough for the planner to prefer
-- the index over a scan on the non-gameplay types.
CREATE INDEX IF NOT EXISTS stream_classification_stream_type_idx
  ON stream_classification (stream_type);
