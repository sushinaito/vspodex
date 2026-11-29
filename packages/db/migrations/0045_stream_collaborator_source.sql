-- stream_collaborator.source: explicit writer-lane provenance.
--
-- Which pass inserted a row (LLM classifier / regex URL extractor /
-- reverse-mention sweep) used to be inferred from fragile combinations of
-- nullable columns, duplicated across every cleanup and reconcile reader.
-- This column makes it a first-class fact; the backfill below applies the
-- exact same signatures the readers used, so lane membership — and therefore
-- every existing behavior — is unchanged.
--
-- The column is deliberately NULLable rather than NOT NULL: the migration
-- runs before the code that populates it is deployed (see README "Apply
-- migrations"), and inserts from the old code in that window must keep
-- succeeding. Readers tolerate NULL via the legacy-signature fallback in
-- packages/db/src/collab-provenance.ts until no such rows remain.

-- Column and constraint are separate statements on purpose. Attached inline,
-- the CHECK rides on ADD COLUMN IF NOT EXISTS — and when the column already
-- exists Postgres skips that WHOLE subcommand with only a NOTICE, constraint
-- included. The backfills and index below still run, so the file reports
-- success while `source` is left permanently unvalidated. Re-running by hand
-- is the normal path in this repo (Drizzle's migration tracking is empty), so
-- DROP IF EXISTS + an unconditional ADD is the idempotent form, matching 0046.
ALTER TABLE stream_collaborator
  ADD COLUMN IF NOT EXISTS source text;

ALTER TABLE stream_collaborator
  DROP CONSTRAINT IF EXISTS stream_collaborator_source_check;
ALTER TABLE stream_collaborator
  ADD CONSTRAINT stream_collaborator_source_check
  CHECK (source IN ('llm', 'regex', 'reverse_mention'));

-- Backfill, most specific lane first.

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

-- 3. Everything else is the LLM lane (including ancient rows with NULL
--    match_score — the readers never singled those out, and neither does
--    this).
UPDATE stream_collaborator
SET source = 'llm'
WHERE source IS NULL;

CREATE INDEX IF NOT EXISTS stream_collaborator_source_idx
  ON stream_collaborator (source);
