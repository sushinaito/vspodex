-- external_streamer: second platform slot — the same person's channel on the
-- other platform (secondary_platform / handle / channel_id / channel_url).
--
-- These columns, their partial-unique indexes and the CHECK were hand-applied
-- to production alongside the closed PR #310 and never recorded here; no code
-- read them until this migration's companion release (worker snapshots both
-- slots, Twitch first; web picks the slot matching the temp page's platform).
-- Recorded so a fresh database matches production. Idempotent.
ALTER TABLE external_streamer ADD COLUMN IF NOT EXISTS secondary_platform text;
ALTER TABLE external_streamer ADD COLUMN IF NOT EXISTS secondary_handle text;
ALTER TABLE external_streamer ADD COLUMN IF NOT EXISTS secondary_channel_id text;
ALTER TABLE external_streamer ADD COLUMN IF NOT EXISTS secondary_channel_url text;

CREATE UNIQUE INDEX IF NOT EXISTS external_streamer_secondary_handle_unique
  ON external_streamer (lower(secondary_handle)) WHERE secondary_handle IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS external_streamer_secondary_channel_id_unique
  ON external_streamer (lower(secondary_channel_id)) WHERE secondary_channel_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'external_streamer_secondary_distinct_check'
  ) THEN
    ALTER TABLE external_streamer
      ADD CONSTRAINT external_streamer_secondary_distinct_check
      CHECK (secondary_platform IS NULL OR secondary_platform <> platform);
  END IF;
END $$;

-- preferred_platform also came from #310. Nothing ever read it, and its
-- NOT NULL DEFAULT 'youtube' left 196 Twitch identities "preferring" YouTube.
-- The primary slot's `platform` is the preference.
ALTER TABLE external_streamer DROP COLUMN IF EXISTS preferred_platform;
