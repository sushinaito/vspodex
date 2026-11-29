-- 0056: clip_video source-span columns — RETROACTIVE, ALREADY ON PROD.
--
-- The four columns were applied to production out of band on 2026-08-09 (with
-- #691/#692, Supabase migration history `clip_video_source_span`) and declared
-- in packages/db/src/schema.ts, but never got a migration file. Nothing reads
-- them on a page, so the gap was invisible — until a database is rebuilt from
-- this directory: Drizzle names every declared column in `INSERT INTO
-- clip_video`, so on such a database every clip ingest and the
-- backfill-clip-spans CLI fail with 42703 while migrations-parity.test.ts (a
-- table-level check) still reports the schema in sync. Types mirror production.
-- Safe to re-run; a no-op on prod.

ALTER TABLE public.clip_video
  ADD COLUMN IF NOT EXISTS source_start_seconds integer;
--> statement-breakpoint

ALTER TABLE public.clip_video
  ADD COLUMN IF NOT EXISTS source_end_seconds integer;
--> statement-breakpoint

ALTER TABLE public.clip_video
  ADD COLUMN IF NOT EXISTS span_method text;
--> statement-breakpoint

ALTER TABLE public.clip_video
  ADD COLUMN IF NOT EXISTS span_confidence real;
