-- Expand before deploying lease-aware workers. Keep POLL_LEASES_ENABLED off
-- until every worker using the old whole-request advisory lock has stopped.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';
ALTER TABLE public.channel_platform_link ADD COLUMN IF NOT EXISTS poll_lease_owner uuid;
ALTER TABLE public.channel_platform_link ADD COLUMN IF NOT EXISTS poll_lease_expires_at timestamptz;
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_constraint WHERE conrelid='public.channel_platform_link'::regclass AND conname='channel_poll_lease_pair') THEN
  ALTER TABLE public.channel_platform_link ADD CONSTRAINT channel_poll_lease_pair
   CHECK((poll_lease_owner IS NULL)=(poll_lease_expires_at IS NULL));
 END IF;
END $$;
COMMIT;
