-- 0050: subtitle_job_status — RETROACTIVE, ALREADY ON PROD.
--
-- The table was created by hand on the production database for the local
-- subtitle runner (scripts/subtitle-backfill.mjs writes it; the watch page's
-- /api/subtitles route reads it for the "processing" pill) and declared in
-- packages/db/src/schema.ts, but never got a migration file. The parity test
-- in src/migrations-parity.test.ts now requires one, and a fresh database
-- needs it to exist. Column types mirror production as of 2026-09-02
-- (`pct` is smallint there; schema.ts reads it as an integer, which is fine).
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS subtitle_job_status (
  platform          text        NOT NULL,
  platform_video_id text        NOT NULL,
  -- 'queued' | 'downloading' | 'asr' | 'translating'
  stage             text        NOT NULL,
  -- 0-100 within the current stage; NULL when indeterminate.
  pct               smallint,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subtitle_job_status_pkey PRIMARY KEY (platform, platform_video_id)
);
--> statement-breakpoint

-- Deny-all RLS posture like every other table (0030): the web app reads this
-- on the direct connection, which bypasses RLS; PostgREST roles get nothing.
ALTER TABLE public.subtitle_job_status ENABLE ROW LEVEL SECURITY;
