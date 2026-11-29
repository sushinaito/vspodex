-- Cursor's automation UI currently issues api2.cursor.sh webhook URLs.
-- 0074 accepted only api.cursor.com, so a real test endpoint could not activate.
-- This changes validation only: no mode, trigger, credential or budget changes.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

DO $$ BEGIN
  -- Batching is optional; do not install or activate it on an unconfigured DB.
  IF to_regclass('cursor_review.config') IS NULL THEN RETURN; END IF;

  ALTER TABLE cursor_review.config DROP CONSTRAINT IF EXISTS config_check;
  ALTER TABLE cursor_review.config DROP CONSTRAINT IF EXISTS cursor_review_config_endpoint_check;
  ALTER TABLE cursor_review.config ADD CONSTRAINT cursor_review_config_endpoint_check
    CHECK (mode <> 'active' OR (url IS NOT NULL AND api_key IS NOT NULL
      AND length(api_key) > 10
      AND (url LIKE 'https://api.cursor.com/%'
        OR url ~ '^https://api2[.]cursor[.]sh/automations/webhook/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')));
END $$;
COMMIT;
