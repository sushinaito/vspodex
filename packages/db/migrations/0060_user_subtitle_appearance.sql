-- Apply before shipping: getSession reads the existing profile row.
-- Nullable, no backfill, no new table, policy, grant, index, or background job.
ALTER TABLE public.user_profile
  ADD COLUMN IF NOT EXISTS subtitle_appearance jsonb;
