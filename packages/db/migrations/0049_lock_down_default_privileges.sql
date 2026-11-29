-- 0049: stop Supabase's default grants from exposing every NEW public table.
--
-- APPLIED on prod 2026-09-02 via the Supabase MCP (`lock_down_default_privileges`
-- + `grok_fn_revoke_public_execute`, owner-approved); kept here so a fresh
-- database gets the same posture. Safe to re-run.
--
-- Background (docs/agent-context/supabase_default_grants_expose_new_tables.md):
-- the `public` schema carries ALTER DEFAULT PRIVILEGES that hand `anon`,
-- `authenticated` and `service_role` ALL privileges on every table, sequence
-- and function the `postgres` role creates. Those are per-role grants, so
-- `REVOKE ... FROM PUBLIC` does nothing to them, and the only thing keeping
-- a table off the public PostgREST endpoint is "RLS enabled with no policies"
-- (migration 0030). Any table created outside the migration flow — a docs
-- kit, a hand-applied statement, an MCP call — starts out readable AND
-- writable with the anon key that ships in every page. That is exactly how
-- `private_grok_webhook` (Cursor webhook URL + bearer key) was exposed from
-- 2026-08-31 to 2026-09-02.
--
-- This app never uses PostgREST as `anon` or `authenticated`: the web server
-- and the worker connect as `postgres` through Drizzle, the browser only
-- calls Supabase Auth (its own schema), and Realtime/Storage are unused. The
-- one PostgREST consumer, the collab-vision Cloudflare worker, uses
-- `service_role`, which this migration deliberately leaves alone.

-- Future objects created by `postgres` (migrations, dashboard SQL, MCP):
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated;
-- FUNCTIONS: this strips the explicit per-role entries Supabase seeded, and
-- nothing more. Postgres grants EXECUTE to PUBLIC on every new function by
-- built-in default, schema-scoped ALTER DEFAULT PRIVILEGES entries are
-- ADDITIVE to that built-in default, and anon/authenticated are members of
-- PUBLIC — so a non-trigger function created here after this migration still
-- comes out callable at /rest/v1/rpc/<fn> with the anon key (verified on
-- prod: stream_collaborator_stamp_grok_source carries `=X/postgres`). The
-- only forms that remove the built-in grant are the global
-- `ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS
-- FROM PUBLIC` (no IN SCHEMA — affects every schema, deliberately not done
-- here) or a per-function `REVOKE EXECUTE … FROM PUBLIC, anon, authenticated`
-- after each CREATE, which is the convention this repo follows (see the DO
-- block below and scripts/db/roles/grok_second_pass_role.sql). Do not read
-- this line as future-proof coverage for functions.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- Existing objects: belt to the RLS suspenders. Every public table already
-- has RLS enabled with no policies (0030 + per-table statements), so this
-- changes nothing observable for the app; it just means a table whose RLS
-- gets switched off by mistake is still not reachable with the public key.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;

-- The grok webhook trigger function is SECURITY DEFINER; it returns `trigger`
-- so PostgREST cannot actually invoke it, but there is no reason for the
-- public roles to hold EXECUTE on it (Supabase advisor 0028/0029). Functions
-- grant EXECUTE to PUBLIC by default and anon/authenticated inherit PUBLIC, so
-- the revoke has to name PUBLIC — revoking from the two roles alone changes
-- nothing (applied on prod as `grok_fn_revoke_public_execute`).
DO $$
BEGIN
  IF to_regprocedure('public.notify_grok_second_pass()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.notify_grok_second_pass() FROM PUBLIC, anon, authenticated;
  END IF;
END $$;
