-- Disposable local/recovery databases only. Supabase owns this catalog on a
-- hosted instance. This subset supports foreign keys and the read-only shape
-- checks in migration 0121. No OAuth client, grant, session or hook is installed.
BEGIN;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS role varchar(255),
  ADD COLUMN IF NOT EXISTS banned_until timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
DO $$ BEGIN
  IF to_regtype('auth.oauth_authorization_status') IS NULL THEN
    CREATE TYPE auth.oauth_authorization_status AS ENUM ('pending', 'approved', 'denied', 'expired');
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS auth.oauth_clients (
  id uuid PRIMARY KEY, updated_at timestamptz, deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS auth.oauth_consents (
  id uuid PRIMARY KEY, user_id uuid, client_id uuid, scopes text,
  revoked_at timestamptz, UNIQUE (user_id, client_id)
);
CREATE TABLE IF NOT EXISTS auth.sessions (
  id uuid PRIMARY KEY, user_id uuid, oauth_client_id uuid,
  not_after timestamptz, scopes text
);
CREATE TABLE IF NOT EXISTS auth.oauth_authorizations (
  id uuid PRIMARY KEY, authorization_id text UNIQUE NOT NULL,
  client_id uuid, user_id uuid, redirect_uri text, scope text, resource text,
  status auth.oauth_authorization_status, expires_at timestamptz
);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid
$$;

-- Migration 0121 requires login-shaped reviewer roles. Set a zero connection
-- limit for the fixture so local demo users cannot connect as either reviewer.
DO $roles$
DECLARE reviewer text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    CREATE ROLE supabase_auth_admin NOLOGIN;
  END IF;
  FOREACH reviewer IN ARRAY ARRAY['grok_second_pass', 'cursor_batch_reviewer'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = reviewer) THEN
      EXECUTE format('CREATE ROLE %I LOGIN CONNECTION LIMIT 0', reviewer);
    ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname = reviewer AND NOT rolcanlogin) THEN
      EXECUTE format('ALTER ROLE %I LOGIN CONNECTION LIMIT 0', reviewer);
    END IF;
  END LOOP;
END $roles$;

REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM PUBLIC, anon, authenticated;
INSERT INTO auth.users (id) VALUES ('00000000-0000-4000-8000-000000000001')
  ON CONFLICT DO NOTHING;
COMMIT;
