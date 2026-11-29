-- Track the last daily refresh of platform-hosted channel profile media.
-- Stream polling can stay frequent while avatar/banner writes are limited
-- by the ingest layer to one refresh per channel per JST day.

ALTER TABLE channel
  ADD COLUMN IF NOT EXISTS media_refreshed_at timestamp with time zone;

UPDATE channel
SET media_refreshed_at = now()
WHERE media_refreshed_at IS NULL
  AND (avatar_url IS NOT NULL OR banner_url IS NOT NULL);
