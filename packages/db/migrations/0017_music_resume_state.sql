-- Persist lightweight cross-session music resume state.
-- This intentionally lives on user_music_preference so the app can hydrate
-- the saved track, autoplay/volume settings, and resume position in one row.

ALTER TABLE user_music_preference
  ADD COLUMN IF NOT EXISTS resume_position_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS resume_updated_at timestamp with time zone NOT NULL DEFAULT now();

ALTER TABLE user_music_preference
  DROP CONSTRAINT IF EXISTS user_music_preference_resume_position_check,
  ADD CONSTRAINT user_music_preference_resume_position_check
  CHECK (resume_position_seconds >= 0 AND resume_position_seconds <= 43200);
