-- Playlists curated by VSpo members on their own platform channels.
-- A snapshot of the streamer's public playlists, refreshed periodically by
-- apps/worker/src/cli/refresh-channel-playlists.ts. We persist these so the
-- channel page can render them without burning YouTube quota per visitor.
--
-- `channel_playlist_item.stream_id` is optional: not every playlist item is
-- a livestream we've ingested (covers, shorts, regular uploads), so the row
-- is self-sufficient with its own title/thumbnail. When the YT video ID does
-- match a stream row, the refresh job links it so we can cross-reference.

CREATE TABLE IF NOT EXISTS channel_playlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid NOT NULL REFERENCES channel(id) ON DELETE cascade,
  platform platform NOT NULL,
  platform_playlist_id text NOT NULL,
  title text NOT NULL,
  description text,
  thumbnail_url text,
  item_count integer NOT NULL DEFAULT 0,
  is_hidden boolean NOT NULL DEFAULT false,
  refreshed_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS channel_playlist_platform_unique
  ON channel_playlist (platform, platform_playlist_id);

CREATE INDEX IF NOT EXISTS channel_playlist_channel_idx
  ON channel_playlist (channel_id, refreshed_at DESC)
  WHERE is_hidden = false;

CREATE TABLE IF NOT EXISTS channel_playlist_item (
  playlist_id uuid NOT NULL REFERENCES channel_playlist(id) ON DELETE cascade,
  position integer NOT NULL,
  platform_video_id text NOT NULL,
  title text,
  thumbnail_url text,
  stream_id uuid REFERENCES stream(id) ON DELETE set null,
  PRIMARY KEY (playlist_id, position)
);

CREATE INDEX IF NOT EXISTS channel_playlist_item_video_idx
  ON channel_playlist_item (platform_video_id);

CREATE INDEX IF NOT EXISTS channel_playlist_item_stream_idx
  ON channel_playlist_item (stream_id)
  WHERE stream_id IS NOT NULL;
