-- Backend playlists for both watch-later streams and music playback queues.
-- `user_playlist.playlist_type` scopes the item target:
--   stream -> user_playlist_item.stream_id
--   music  -> user_playlist_item.performance_id

CREATE TABLE IF NOT EXISTS user_playlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES user_profile(id) ON DELETE cascade,
  playlist_type text NOT NULL,
  name text NOT NULL,
  display_order integer NOT NULL DEFAULT 0,
  repeat_mode text NOT NULL DEFAULT 'all',
  shuffle_enabled boolean NOT NULL DEFAULT false,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT user_playlist_type_check CHECK (playlist_type IN ('stream', 'music')),
  CONSTRAINT user_playlist_repeat_mode_check CHECK (repeat_mode IN ('off', 'all', 'one')),
  CONSTRAINT user_playlist_name_not_empty_check CHECK (length(trim(name)) > 0)
);

CREATE INDEX IF NOT EXISTS user_playlist_user_type_order_idx
  ON user_playlist (user_id, playlist_type, display_order);

CREATE UNIQUE INDEX IF NOT EXISTS user_playlist_user_type_name_unique
  ON user_playlist (user_id, playlist_type, name);

CREATE TABLE IF NOT EXISTS user_playlist_item (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  playlist_id uuid NOT NULL REFERENCES user_playlist(id) ON DELETE cascade,
  stream_id uuid REFERENCES stream(id) ON DELETE cascade,
  performance_id uuid REFERENCES performance(id) ON DELETE cascade,
  display_order integer NOT NULL DEFAULT 0,
  added_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT user_playlist_item_target_check CHECK (
    (stream_id IS NOT NULL AND performance_id IS NULL)
    OR
    (stream_id IS NULL AND performance_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS user_playlist_item_playlist_order_idx
  ON user_playlist_item (playlist_id, display_order);

CREATE UNIQUE INDEX IF NOT EXISTS user_playlist_item_stream_unique
  ON user_playlist_item (playlist_id, stream_id)
  WHERE stream_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS user_playlist_item_performance_unique
  ON user_playlist_item (playlist_id, performance_id)
  WHERE performance_id IS NOT NULL;
