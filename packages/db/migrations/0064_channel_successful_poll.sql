-- Apply manually before deploying the matching worker writer / web reader.
-- NULL means no successful poll has been observed by the new writer.
-- last_polled_at remains the attempt scheduler; never backfill success from it.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE public.channel_platform_link
  ADD COLUMN IF NOT EXISTS last_successful_poll_at timestamptz;
COMMIT;
