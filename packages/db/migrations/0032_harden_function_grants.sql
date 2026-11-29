-- Harden function grants + pin search_path. Applied to prod 2026-07-24 via
-- Supabase MCP (migration tracking here is known-broken — see
-- packages/db/migrations/0031_collab_vision.sql). Committed for schema parity
-- so a fresh apply reproduces the hardened state.
--
-- Found by the Supabase security linter (`get_advisors`) after 0031 landed.

-- 1. mlingo_get / mlingo_set were SECURITY DEFINER (they bypass RLS) AND
--    executable by `anon` — i.e. by anyone holding the public anon key that
--    ships to every browser. mlingo_set takes arbitrary jsonb, so that was an
--    unauthenticated arbitrary-write path into mlingo_sync via
--    POST /rest/v1/rpc/mlingo_set.
--
--    Safe to revoke: `mlingo` appears NOWHERE in this repo (no caller in
--    apps/, packages/, or scripts/ on any branch) and mlingo_sync has 0 rows
--    and has never held any. Abandoned experiment. The functions are left in
--    place rather than dropped so this stays trivially reversible — if
--    something external turns out to need them, re-GRANT rather than rebuild.
REVOKE EXECUTE ON FUNCTION public.mlingo_get(text) FROM anon, authenticated, public;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.mlingo_set(text, jsonb, bigint) FROM anon, authenticated, public;
--> statement-breakpoint

-- 2. Pin collab_vision_candidates' search_path (linter 0011,
--    function_search_path_mutable). An unpinned search_path lets a caller's
--    role-level setting change how the unqualified names in the body resolve.
--    Pinned to `public` rather than '' because the body references stream,
--    channel, stream_classification, stream_collaborator and
--    channel_platform_link unqualified.
ALTER FUNCTION public.collab_vision_candidates() SET search_path = public;
--> statement-breakpoint

-- 3. Only the collab-vision Worker (service_role) ever calls the candidates
--    function. It is SECURITY INVOKER, so RLS already returned anon zero rows,
--    but leaving EXECUTE open let an unauthenticated caller make the DB run
--    the live-stream self-join for nothing. Defense in depth.
REVOKE EXECUTE ON FUNCTION public.collab_vision_candidates() FROM anon, authenticated, public;
