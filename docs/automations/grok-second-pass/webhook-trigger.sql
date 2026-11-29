-- Near-real-time trigger for the grok-second-pass automation.
-- APPLIED on prod (table + function + triggers; Bearer auth verified end to end
-- in #897, go-live-only gating in #908). Kept here so it stays re-applyable and
-- so the live objects have a reviewable source of truth.
-- The 2026-09-01 split keeps this URL on the original webhook-only automation
-- and moves the cron to `grok-second-pass-sweep` (`0 0 */3 * * *`, no webhook).
-- Do not re-run this file for that split. Rotate later with retarget-webhook.sql.
-- Re-apply only with the Automation's Webhook trigger endpoint URL + API key.
--
-- Prerequisite, checked on prod 2026-08-30: `pg_net` is NOT installed and there
-- is no `supabase_functions` schema, so the usual Dashboard "Database Webhooks"
-- wrapper (`supabase_functions.http_request`) does not exist here. This script
-- therefore calls `net.http_post` directly and needs no Dashboard step beyond
-- creating the extension, which line 1 below does.
--
-- Apply on a direct/session connection as the project owner:
--   psql "$SUPABASE_DIRECT_URL" \
--     -v url="https://api.cursor.com/…" -v api_key="…" \
--     -f docs/automations/grok-second-pass/webhook-trigger.sql

\set ON_ERROR_STOP on

CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- Endpoint + key live in a table, not inlined in the function body: a function
-- body is world-readable via pg_catalog, so an inlined key would be visible to
-- every role on the database (grok_second_pass included). This table must be
-- readable only by its owner (the SECURITY DEFINER function below reads it as
-- the owner), so the grants have to be locked down BY ROLE NAME, not just PUBLIC:
--
--   * Supabase's `public` schema carries ALTER DEFAULT PRIVILEGES that grant
--     every new table to anon / authenticated / service_role explicitly. Those
--     are per-role grants, and `REVOKE ... FROM PUBLIC` does not touch them —
--     the first version of this file did only that, and the key was readable
--     over PostgREST with the public anon key (found + fixed live 2026-09-02,
--     migration `lock_down_private_grok_webhook`).
--   * RLS with no policies is the belt to that suspender: even if a future
--     default grant sneaks a role back in, a non-owner, non-BYPASSRLS role
--     sees zero rows. (grok_second_pass IS BYPASSRLS, which is why its role
--     file ALSO revokes this table explicitly — see
--     scripts/db/roles/grok_second_pass_role.sql.)
CREATE TABLE IF NOT EXISTS private_grok_webhook (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  url         text NOT NULL,
  api_key     text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private_grok_webhook ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private_grok_webhook FROM PUBLIC, anon, authenticated, service_role;

-- Tolerate the dashboard's copy button handing over the whole header line
-- ("Authorization: Bearer crsr_…", any case, with or without the
-- "Authorization:" label, possibly with a trailing newline) instead of the
-- bare key — storing that doubles the header and Cursor answers 401
-- "Invalid API key" (#897).
INSERT INTO private_grok_webhook (id, url, api_key)
VALUES (
  true,
  btrim(:'url'),
  btrim(regexp_replace(:'api_key', '^\s*(Authorization\s*:\s*)?Bearer\s+', '', 'i'))
)
ON CONFLICT (id) DO UPDATE
  SET url = EXCLUDED.url, api_key = EXCLUDED.api_key, updated_at = now();

-- Fire-and-forget: net.http_post queues the request in pg_net's background
-- worker, so this never blocks (or fails) the tsubaki worker's own INSERT.
CREATE OR REPLACE FUNCTION notify_grok_second_pass()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  cfg private_grok_webhook%ROWTYPE;
BEGIN
  SELECT * INTO cfg FROM private_grok_webhook WHERE id;
  IF NOT FOUND THEN
    RETURN NULL;  -- not configured yet: stay silent rather than error
  END IF;

  PERFORM net.http_post(
    url     := cfg.url,
    -- Cursor authenticates webhook POSTs with a Bearer token, not x-api-key
    -- (verified 2026-08-31: x-api-key → 401).
    headers := jsonb_build_object(
                 'Content-Type',  'application/json',
                 'Authorization', 'Bearer ' || cfg.api_key),
    body    := jsonb_build_object(
                 'stream_id', NEW.id,
                 'status',    NEW.status::text,
                 'event',     TG_OP),
    timeout_milliseconds := 5000
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_grok_second_pass ON stream;
DROP TRIGGER IF EXISTS trg_notify_grok_second_pass_ins ON stream;
DROP TRIGGER IF EXISTS trg_notify_grok_second_pass_upd ON stream;

-- Two triggers, not one: a WHEN clause on a trigger that covers INSERT may not
-- reference OLD (and TG_OP is not visible in WHEN), so the "new tile" and
-- "transitioned into live" cases have to be declared separately.

-- New visible tile that is ALREADY live (guerrilla streams: inserted live, no
-- scheduled phase, so the UPDATE-transition trigger below never fires for
-- them). Scheduled-tile creation deliberately does NOT fire (owner decision
-- 2026-09-01): the worker classifies minutes after insert — before a webhook
-- run could boot — so a creation-time review corrects rather than pre-empts,
-- and corrections on a stream starting hours away have hours of slack. The
-- 3-hour sweep owns scheduled-tile hygiene. ~25 fires/day instead of ~50.
CREATE TRIGGER trg_notify_grok_second_pass_ins
AFTER INSERT ON stream
FOR EACH ROW
WHEN (NEW.is_hidden = false AND NEW.status = 'live')
EXECUTE FUNCTION notify_grok_second_pass();

-- Existing tile *transitioning* into live. Gating on the transition (not just
-- the new value) keeps every viewer-count or title refresh of an
-- already-running stream from firing.
CREATE TRIGGER trg_notify_grok_second_pass_upd
AFTER UPDATE OF status ON stream
FOR EACH ROW
WHEN (
  NEW.is_hidden = false
  AND NEW.status = 'live'
  AND OLD.status IS DISTINCT FROM NEW.status
)
EXECUTE FUNCTION notify_grok_second_pass();

-- Rollback:
--   DROP TRIGGER IF EXISTS trg_notify_grok_second_pass_ins ON stream;
--   DROP TRIGGER IF EXISTS trg_notify_grok_second_pass_upd ON stream;
--   DROP FUNCTION IF EXISTS notify_grok_second_pass();
--   DROP TABLE IF EXISTS private_grok_webhook;
