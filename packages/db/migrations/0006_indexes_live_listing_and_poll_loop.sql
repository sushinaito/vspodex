-- Add two indexes to speed up hot-path queries.
--
-- 1. stream_status_idx — partial index on `stream(status)` filtered to the
--    only rows the live-feed list page ever cares about
--    (status='live' AND is_hidden=false). The list query in
--    apps/web/.../live currently sequential-scans the stream table because
--    no existing composite index leads with `status` alone (we have
--    `(status, scheduled_start_at)` but the planner can prefer a tighter
--    partial index for this specific predicate). The partial form keeps the
--    index tiny (only currently-live, non-hidden rows) and matches the
--    exact predicate the list query uses.
--
-- 2. channel_platform_link_last_polled_idx — supports the worker's poll
--    loop (apps/worker/src/cli/poll.ts:117) which does
--    `ORDER BY last_polled_at NULLS FIRST LIMIT 50` to pick the oldest
--    50 channels each tick. There's an existing
--    `channel_platform_link_polling_idx` on the same column, but we add
--    a second named index to match the schema.ts declaration and make the
--    intent explicit; the planner will pick whichever it prefers.
--    (Drizzle treats the schema as the source of truth — the existing
--    index will be removed in a future cleanup if it proves redundant.)
--
-- Both indexes are created with CREATE INDEX CONCURRENTLY so the
-- rollout does not block writes on the stream / channel_platform_link
-- tables. Note that CONCURRENTLY cannot run inside an explicit
-- transaction — this migration is therefore intended to be applied
-- out-of-band (Supabase SQL editor, psql, or supabase mcp), the same
-- way 0001-0005 were applied in this repo, NOT via
-- `pnpm --filter @tsukimi/db migrate`, which wraps the batch in a
-- single transaction and would error.

CREATE INDEX CONCURRENTLY IF NOT EXISTS "stream_status_idx"
  ON "stream" ("status")
  WHERE is_hidden = false AND status = 'live';
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "channel_platform_link_last_polled_idx"
  ON "channel_platform_link" ("last_polled_at");
