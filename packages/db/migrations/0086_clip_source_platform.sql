-- Apply before deploying readers/writers of source_platform.
-- Historical clips and old writers default to YouTube; no table-wide UPDATE.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE public.clip_video
  ADD COLUMN IF NOT EXISTS source_platform public.platform NOT NULL DEFAULT 'youtube';
COMMIT;
