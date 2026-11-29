-- Enable RLS (deny-all, no policies) on the four public tables that were
-- created AFTER 0002_rls_and_extensions and never had RLS turned on, so they
-- are currently readable by the Supabase `anon` role through PostgREST:
--
--   stream_note            (added in 0028_stream_note)
--   stream_viewer_snapshot (added in 0029_stream_viewer_snapshot)
--   chat_event             (added in 0022_chat_events)
--   chat_ingest_state      (added in 0022_chat_events)
--
-- Same model as every other table in this DB (see 0002): the Next.js app and
-- the worker read/write through Drizzle on the direct DB connection
-- (service-role / postgres, which BYPASSES RLS), and the browser only talks to
-- our Server Actions / Route Handlers, never to PostgREST. Enabling RLS with
-- NO policies therefore means PostgREST returns empty for anon/authenticated
-- browsers while our server-side queries continue to work unchanged.
--
-- NOTE: this repo's migration tracking is known-broken, so this file is
-- applied to production MANUALLY via the Supabase MCP, not via `pnpm db
-- migrate`. It is committed here for schema parity and documentation.

ALTER TABLE public.stream_note            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_viewer_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_event             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_ingest_state      ENABLE ROW LEVEL SECURITY;
