-- External streamers — non-roster channels mentioned in a host's
-- description via a YouTube/Twitch URL or @handle.
--
-- The poll loop NEVER tracks these channels. This table is a side-record
-- so the chip strip can render "feat. <external name>" and link out,
-- instead of having to pin a real roster member that doesn't exist.
--
-- Population: the classifier (apps/worker/src/cli/classify-streams.ts)
-- runs a regex over each stream description after the LLM pass, drops
-- anything that matches a known roster handle / platform_channel_id, and
-- upserts the remainder here. Each new row lands as review_status='pending'
-- and an admin promotes it once after sanity-checking the display name.
-- Approved rows chip; pending rows don't — same convention as
-- stream_collaborator.

CREATE TABLE IF NOT EXISTS external_streamer (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  raw_name              text NOT NULL,
  display_name          text,
  platform              text,
  channel_url           text,
  platform_handle       text,
  platform_channel_id   text,
  avatar_url            text,
  first_seen_stream_id  uuid REFERENCES stream(id) ON DELETE SET NULL,
  review_status         review_status NOT NULL DEFAULT 'pending',
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Two partial-unique indexes. A row may carry handle OR channel_id OR
-- both; when present each is independently unique. Lowered to make
-- "@Kkb_Yumi" and "@kkb_yumi" the same row.
CREATE UNIQUE INDEX IF NOT EXISTS external_streamer_handle_unique
  ON external_streamer (lower(platform_handle))
  WHERE platform_handle IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS external_streamer_channel_id_unique
  ON external_streamer (lower(platform_channel_id))
  WHERE platform_channel_id IS NOT NULL;
--> statement-breakpoint
-- Fallback dedup for rows where neither handle nor channel_id is set
-- (rare — would only happen if the regex extracts a display name without
-- a URL, which we don't currently do).
CREATE UNIQUE INDEX IF NOT EXISTS external_streamer_raw_name_unique
  ON external_streamer (lower(raw_name));
--> statement-breakpoint
-- Admin review queue — surfaces pending rows newest-first.
CREATE INDEX IF NOT EXISTS external_streamer_review_idx
  ON external_streamer (review_status, created_at DESC);
--> statement-breakpoint
ALTER TABLE external_streamer ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Link stream_collaborator rows to this table. Matched roster rows and
-- external rows are mutually exclusive in practice (different writers).
-- The XOR check guards against future code paths setting both columns by
-- accident, which would confuse the chip query.
ALTER TABLE stream_collaborator
  ADD COLUMN IF NOT EXISTS external_streamer_id uuid
  REFERENCES external_streamer(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE stream_collaborator
  DROP CONSTRAINT IF EXISTS stream_collaborator_xor_check;
--> statement-breakpoint
ALTER TABLE stream_collaborator
  ADD CONSTRAINT stream_collaborator_xor_check
  CHECK (NOT (matched_channel_id IS NOT NULL AND external_streamer_id IS NOT NULL));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_collaborator_external_idx
  ON stream_collaborator (external_streamer_id)
  WHERE external_streamer_id IS NOT NULL;
