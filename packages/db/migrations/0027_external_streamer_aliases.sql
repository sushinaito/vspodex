-- Aliases column for `external_streamer` — mirrors the `aliases` field on
-- `channel` so the LLM-collaborator verifier can resolve a rawName like
-- "かみと" or "カミト" against an external streamer whose canonical
-- display_name and handles are romanised ("Kamito", "kamito_jp"). Without
-- aliases, pg_trgm similarity across CJK ↔ ASCII scripts is structurally 0
-- and the chip never auto-links for JP mentions.
--
-- Defaults to an empty array. Backfilled per-row (see same-deploy commit
-- updating `kamito_jp` with ['かみと','カミト','Kamito','kamito']).

ALTER TABLE external_streamer
  ADD COLUMN IF NOT EXISTS aliases text[] NOT NULL DEFAULT ARRAY[]::text[];
