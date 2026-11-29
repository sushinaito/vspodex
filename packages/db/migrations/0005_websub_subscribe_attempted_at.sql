-- Add websub_subscribe_attempted_at to channel_platform_link.
--
-- The renewal subcommand previously wrote websub_expires_at = now() + lease
-- optimistically, immediately after the hub returned 202 Accepted on the
-- subscribe POST. The hub's actual verification (a GET back to our /api/websub
-- callback with hub.mode=subscribe) is async — if that GET ever failed to
-- reach us, our DB would still claim the channel was subscribed, but YouTube
-- would have dropped the registration without telling us. We hit exactly this
-- failure mode: 32/32 channels showed valid leases yet zero inbound POST
-- notifications had ever arrived.
--
-- Fix is a two-column split:
--   * websub_subscribe_attempted_at — set when we POST subscribe to the hub.
--     Used by the renewal cron to back off retries (don't hammer the hub if
--     we tried within the last hour).
--   * websub_expires_at — written ONLY by the GET verification handler when
--     the hub confirms by echoing our challenge. Now means "the hub
--     definitely has us registered until this timestamp."
--
-- The renewal cron's WHERE clause becomes:
--   websub_expires_at IS NULL OR websub_expires_at < now() + interval '24 hours'
--   AND (websub_subscribe_attempted_at IS NULL
--        OR websub_subscribe_attempted_at < now() - interval '1 hour')
-- so a row that's never verified gets retried hourly until it works.

ALTER TABLE channel_platform_link
  ADD COLUMN websub_subscribe_attempted_at TIMESTAMPTZ;
