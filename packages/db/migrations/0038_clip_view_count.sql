-- View counts on clip cards.
--
-- `videos.list` bills 1 quota unit per call regardless of how many `part`s you
-- ask for, so `statistics` rides the enrichment call clip ingest already makes
-- and the number costs nothing at ingest time.
--
-- The refresh is the part that costs anything, and it is the part that matters:
-- a clip is ingested minutes after upload, when its true view count is ~0. A
-- number captured once and never refreshed would be wrong for the entire life
-- of the card. `view_count_updated_at` exists so the daemon's sweep can order
-- by staleness and re-read the whole corpus (~34k visible clips → ~674 units)
-- roughly once a day, ~1% of the 60k/day ceiling.
--
-- NULL is load-bearing in both columns: it covers "never fetched" AND "the
-- uploader hid the counter". The UI omits the segment rather than rendering a
-- 0 that is not true, so nothing downstream may COALESCE it to zero.

ALTER TABLE clip_video
  ADD COLUMN IF NOT EXISTS view_count            bigint,
  ADD COLUMN IF NOT EXISTS view_count_updated_at timestamptz;

COMMENT ON COLUMN clip_video.view_count IS
  'Lifetime views from videos.list?part=statistics. NULL = never fetched or counter hidden by the uploader; never coalesce to 0.';
COMMENT ON COLUMN clip_video.view_count_updated_at IS
  'When view_count was last read. Bumped on every successful read even if the count did not move, so the refresh sweep advances past dormant rows.';

-- Guard against a negative sneaking in from a bad parse.
ALTER TABLE clip_video
  DROP CONSTRAINT IF EXISTS clip_video_view_count_check;
ALTER TABLE clip_video
  ADD CONSTRAINT clip_video_view_count_check
  CHECK (view_count IS NULL OR view_count >= 0);

-- The sweep's batch query: least-recently-refreshed first, so the 34k rows that
-- start life NULL drain before anything is re-read. Partial on 'visible'
-- because hidden clips render nowhere and refreshing them would spend quota on
-- rows no viewer can reach.
--
-- published_at is part of the KEY, not decoration. On the first rollout every
-- row's view_count_updated_at is NULL, so the leading column cannot order them
-- at all and the backfill would fill the corpus in random physical order —
-- leaving the front page of /clips half-populated for most of a day.
-- Newest-first inside the NULL group drains exactly the clips people are
-- looking at first, and covering both keys keeps it an index scan rather than
-- a 34k-row sort.
CREATE INDEX IF NOT EXISTS clip_video_view_refresh_idx
  ON clip_video (view_count_updated_at ASC NULLS FIRST, published_at DESC)
  WHERE status = 'visible';
