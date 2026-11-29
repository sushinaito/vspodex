-- Persist the viewer's preferred UI language.

ALTER TABLE user_profile
  ADD COLUMN IF NOT EXISTS ui_language text NOT NULL DEFAULT 'zh-Hant';

DO $$
BEGIN
  ALTER TABLE user_profile
    ADD CONSTRAINT user_profile_ui_language_check
    CHECK (ui_language IN ('zh-Hant', 'zh-Hans', 'en', 'ja'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
