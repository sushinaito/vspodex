-- Shareable/importable user playlists.
-- Existing rows remain private and manual; unlisted playlists get a random
-- share_token from the server action when the owner enables sharing.

ALTER TABLE user_playlist
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS share_token text,
  ADD COLUMN IF NOT EXISTS published_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS import_source text NOT NULL DEFAULT 'manual';

ALTER TABLE user_playlist
  DROP CONSTRAINT IF EXISTS user_playlist_visibility_check,
  ADD CONSTRAINT user_playlist_visibility_check CHECK (visibility IN ('private', 'unlisted'));

ALTER TABLE user_playlist
  DROP CONSTRAINT IF EXISTS user_playlist_import_source_check,
  ADD CONSTRAINT user_playlist_import_source_check CHECK (import_source IN ('manual', 'tsubaki_share', 'json', 'youtube'));

CREATE UNIQUE INDEX IF NOT EXISTS user_playlist_share_token_unique
  ON user_playlist (share_token)
  WHERE share_token IS NOT NULL;

ALTER TABLE public.user_playlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_playlist_item ENABLE ROW LEVEL SECURITY;
