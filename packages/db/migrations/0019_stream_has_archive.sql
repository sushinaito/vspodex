-- Distinguish ended Twitch broadcasts that have a watchable VOD from those
-- that don't. Twitch users can disable VOD archiving at the channel level;
-- when they do, the broadcast still flows through helix/streams while live
-- but never appears in helix/videos. Our adapter persisted those with the
-- ephemeral 12-digit stream-id as platformVideoId. When the broadcast ended,
-- orphan reconciliation flipped the row to status='ended' — at which point
-- the stream-id no longer resolves to anything on Twitch and the card became
-- a dead link in the past-streams tab.
--
-- New flag: stream.has_archive. The Twitch adapter sets it from the live↔VOD
-- correlation result; YouTube always sets it true (broadcasts that ended
-- remain available as videos via liveStreamingDetails). The user-facing
-- past-stream queries filter on has_archive=true so un-archived broadcasts
-- still occupy a status='ended' row (analytics, history) but stop surfacing
-- in archive lists.
--
-- Default true so existing rows — which are predominantly playable YouTube
-- archives — keep showing up. The companion `backfill-twitch-archives` CLI
-- refines historical Twitch rows by cross-referencing helix/videos.

ALTER TABLE stream
  ADD COLUMN IF NOT EXISTS has_archive boolean NOT NULL DEFAULT true;
--> statement-breakpoint
-- Partial index supports `WHERE status='ended' AND has_archive=true ORDER BY
-- actual_end_at DESC`. Mirrors stream_ended_recent_idx (0010) but narrowed
-- further by the new flag so the planner can walk straight down the
-- visible-archive set.
CREATE INDEX IF NOT EXISTS stream_ended_archive_visible_idx
  ON stream (actual_end_at DESC)
  WHERE status = 'ended' AND is_hidden = false AND has_archive = true;
