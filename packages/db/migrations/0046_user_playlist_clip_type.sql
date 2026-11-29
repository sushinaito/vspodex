-- Align user_playlist.playlist_type's CHECK with the TypeScript union.
--
-- UserPlaylistType has included 'clip' since the clip-target item columns
-- landed (0032 added user_playlist_item.clip_video_id + its XOR arm), but
-- the playlist-level CHECK still only allowed ('stream', 'music'). A 'clip'
-- playlist type-checked in TS and was rejected by Postgres at runtime.
-- Nothing writes clip playlists yet, so extending the CHECK is a no-op for
-- live data — it just makes the two definitions agree before the feature
-- that relies on them ships.

ALTER TABLE user_playlist DROP CONSTRAINT IF EXISTS user_playlist_type_check;
ALTER TABLE user_playlist ADD CONSTRAINT user_playlist_type_check
  CHECK (playlist_type IN ('stream', 'music', 'clip'));
