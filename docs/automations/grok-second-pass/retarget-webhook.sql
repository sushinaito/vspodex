-- OPTIONAL: rotate the grok go-live destination to a NEW Cursor webhook
-- URL. Not part of the 2026-09-01 split — that split keeps the existing
-- hook on grok-second-pass and only moves the schedule to
-- grok-second-pass-sweep. Use this later if the key is lost or the
-- endpoint is regenerated. The INSERT/UPDATE triggers on public.stream
-- stay as they are; only the destination URL + key change.
--
-- Apply on a direct/session connection as the project owner:
--   psql "$SUPABASE_DIRECT_URL" \
--     -v url="https://api2.cursor.sh/…" \
--     -v api_key="crsr_…" \
--     -f docs/automations/grok-second-pass/retarget-webhook.sql
--
-- Paste the bare key, or the whole "Authorization: Bearer crsr_…" line, or
-- "Bearer crsr_…" — the same sanitizer as webhook-trigger.sql strips any
-- header prefix (any case, surrounding whitespace / trailing newline) so a
-- doubled "Bearer Bearer" does not 401 silently from net.http_post. Keep the
-- two expressions identical: they write the same credential column.

\set ON_ERROR_STOP on

INSERT INTO private_grok_webhook (id, url, api_key)
VALUES (
  true,
  btrim(:'url'),
  btrim(regexp_replace(:'api_key', '^\s*(Authorization\s*:\s*)?Bearer\s+', '', 'i'))
)
ON CONFLICT (id) DO UPDATE
  SET url = EXCLUDED.url, api_key = EXCLUDED.api_key, updated_at = now();

-- Sanity: one row, URL host looks like a Cursor webhook, key is non-empty.
-- Does not print the secret.
SELECT length(url) AS url_chars,
       length(api_key) AS key_chars,
       updated_at
  FROM private_grok_webhook
 WHERE id;
