-- Curated YouTube music covers and one per-user music player preference.
-- Music tracks are intentionally separate from `stream`: stream rows are
-- livestream broadcasts, while covers are normal uploaded videos.

CREATE TABLE IF NOT EXISTS music_track (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  channel_id uuid NOT NULL REFERENCES channel(id) ON DELETE cascade,
  platform platform DEFAULT 'youtube' NOT NULL,
  platform_video_id text NOT NULL,
  title text NOT NULL,
  thumbnail_url text,
  duration_seconds integer,
  is_active boolean DEFAULT true NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS music_track_platform_video_unique
  ON music_track USING btree (platform, platform_video_id);

CREATE INDEX IF NOT EXISTS music_track_channel_idx
  ON music_track USING btree (channel_id);

CREATE INDEX IF NOT EXISTS music_track_active_idx
  ON music_track USING btree (created_at)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS user_music_preference (
  user_id uuid PRIMARY KEY REFERENCES user_profile(id) ON DELETE cascade,
  music_track_id uuid REFERENCES music_track(id) ON DELETE set null,
  autoplay_enabled boolean DEFAULT false NOT NULL,
  volume integer DEFAULT 60 NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT user_music_preference_volume_check CHECK (volume >= 0 AND volume <= 100)
);

CREATE INDEX IF NOT EXISTS user_music_preference_track_idx
  ON user_music_preference USING btree (music_track_id);

ALTER TABLE public.music_track ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_music_preference ENABLE ROW LEVEL SECURITY;
