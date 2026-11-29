-- Local/recovery bootstrap ONLY, before public migrations. Never apply this
-- shim to Supabase: the provider owns auth.users and all of its other fields.
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE ALL ON auth.users FROM PUBLIC, anon, authenticated;
-- getDevSession inserts the profile for this fixture; ordinary requests never
-- need production Auth-admin privileges or create Auth identities.
INSERT INTO auth.users (id) VALUES ('00000000-0000-4000-8000-000000000001')
  ON CONFLICT DO NOTHING;
