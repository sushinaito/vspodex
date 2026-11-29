-- Apply before the snapshot writer / reviewer reader release. No backfill or
-- default: generic row modification times are not metadata observations.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='8s';
ALTER TABLE public.stream ADD COLUMN IF NOT EXISTS title_observed_at timestamptz;
ALTER TABLE public.stream ADD COLUMN IF NOT EXISTS title_observed_hash text;
COMMENT ON COLUMN public.stream.title_observed_at IS
  'Full snapshot metadata receipt time, persisted only when the existing upsert writes; status-only updates do not renew it.';
COMMENT ON COLUMN public.stream.title_observed_hash IS
  'MD5 of the exact observed title, for change detection only. Readers require equality with md5(title); never an authentication hash.';
COMMIT;
