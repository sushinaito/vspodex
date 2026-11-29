-- Close the stream_collaborator.source rollout: stamp the window rows, then
-- take the column NOT NULL.
--
-- 0045 added the column, backfilled every row that existed at that moment, and
-- left it NULLable on purpose so inserts from the not-yet-redeployed worker
-- kept succeeding. Those window inserts are NOT a draining backlog: all three
-- writers use ON CONFLICT (stream_id, raw_name) DO NOTHING, so a row written
-- unstamped is never revisited and stays NULL forever. This migration is what
-- actually ends the window.
--
-- ⚠ APPLY ONLY AFTER the worker is confirmed running code that stamps `source`
-- (i.e. after PR #789 deploys AND the tsubaki-worker deploy hook has been
-- fired — worker auto-deploy is off, so a merge alone does not redeploy it).
-- Applying this while old code is still inserting makes the next unstamped
-- INSERT fail with a NOT NULL violation, which would drop collaborator writes
-- on the floor. Verify first:
--
--   SELECT count(*) FROM stream_collaborator WHERE source IS NULL;  -- note it
--   -- wait one full classify pass, then re-run: the number must NOT have grown
--
-- The three UPDATEs below are 0045's arms verbatim, in the same order, so a
-- window row is classified by the same signature its pre-existing twin was.
-- Blanket-stamping the remainder 'llm' would be wrong: unstamped means "old
-- writer", not "LLM lane".

-- 1. Reverse-mention rows: roster-matched, no score, confidence 1.0,
--    pre-approved, raw_name pinned to the display_name.
UPDATE stream_collaborator sc
SET source = 'reverse_mention'
WHERE sc.source IS NULL
  AND sc.external_streamer_id IS NULL
  AND sc.matched_channel_id IS NOT NULL
  AND sc.match_score IS NULL
  AND sc.confidence = 1.0
  AND sc.review_status = 'approved'
  AND sc.raw_name = (SELECT c.display_name FROM channel c WHERE c.id = sc.matched_channel_id);

-- 2. Regex-extractor rows: external, no score, confidence 1.0, raw_name in
--    the URL/handle shape only that extractor can produce.
UPDATE stream_collaborator sc
SET source = 'regex'
WHERE sc.source IS NULL
  AND sc.external_streamer_id IS NOT NULL
  AND sc.match_score IS NULL
  AND sc.confidence = 1.0
  AND sc.raw_name ~ '^(UC[A-Za-z0-9_-]{20,24}|[A-Za-z0-9._-]{3,30})$';

-- 3. Everything else is the LLM lane, same as 0045's step 3.
UPDATE stream_collaborator
SET source = 'llm'
WHERE source IS NULL;

-- Takes ACCESS EXCLUSIVE and full-scans to validate. stream_collaborator is
-- small enough for that to be a blip; if it ever isn't, the CHECK-then-VALIDATE
-- dance is the online alternative.
ALTER TABLE stream_collaborator
  ALTER COLUMN source SET NOT NULL;
