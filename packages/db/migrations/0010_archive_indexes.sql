-- Two partial indexes to keep "ended" stream queries fast after the
-- archive backfill (apps/worker/src/cli/backfill-archives.ts) lands many
-- thousands of historical rows per channel.
--
-- 1. stream_ended_recent_idx — supports the home-page recent-streams feed
--    (apps/web/lib/streams/queries.ts listRecentStreams), which filters
--      WHERE status='ended' AND is_hidden=false AND actual_end_at > since
--      ORDER BY actual_end_at DESC
--    Today no index leads with status='ended' so the planner does a wide
--    scan + materialized sort. With backfill, that scan grows from
--    ~24h-of-rows to ~years-of-rows. A partial index on actual_end_at,
--    filtered to the ended+visible set, lets the planner walk in
--    descending order and stop as soon as the time-window cutoff is hit.
--
-- 2. stream_ended_archive_idx — supports the per-channel archive page
--    (apps/web/app/channel/[slug]/archive) and the watch-page sidebar's
--    listChannelStreams(channelId, 'ended', ...) call. WHERE channel_id=?
--    AND status='ended' AND is_hidden=false ORDER BY actual_end_at DESC
--    is satisfied by an index leading on channel_id (so each channel's
--    rows are clustered) and ordered by actual_end_at DESC second (so the
--    sort is free).
--
-- Both indexes are partial on (status='ended' AND is_hidden=false), which
-- keeps them small relative to the full stream table — they only cover
-- rows that the queries above actually touch.
--
-- CREATE INDEX CONCURRENTLY can't run inside a transaction, so apply this
-- migration out-of-band (Supabase SQL editor, psql, or supabase mcp), the
-- same way 0001-0009 were applied. Drizzle's batch migrator wraps the file
-- in a single tx and would error.

CREATE INDEX CONCURRENTLY IF NOT EXISTS "stream_ended_recent_idx"
  ON "stream" ("actual_end_at" DESC)
  WHERE status = 'ended' AND is_hidden = false;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "stream_ended_archive_idx"
  ON "stream" ("channel_id", "actual_end_at" DESC)
  WHERE status = 'ended' AND is_hidden = false;
