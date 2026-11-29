-- Enable RLS on every public table.
-- The Next.js app reads/writes through Drizzle on the direct DB connection
-- (postgres superuser, which bypasses RLS). The browser only ever talks to
-- our Server Actions / Route Handlers, never to PostgREST. Enabling RLS with
-- no policies therefore means: PostgREST returns empty for anon and
-- authenticated browsers, our server queries continue to work as before.

ALTER TABLE public.channel                 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_platform_link   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_status_history   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.websub_event            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_message            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_live_presence      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_cursor             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_profile            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_role_assignment    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_favorite           ENABLE ROW LEVEL SECURITY;

-- Move pg_trgm out of public into a dedicated extensions schema.
-- Supabase's default search_path on the postgres role already includes
-- `extensions`, so SQL like `WHERE title % $1` keeps working unchanged.
CREATE SCHEMA IF NOT EXISTS extensions;
ALTER EXTENSION pg_trgm SET SCHEMA extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
