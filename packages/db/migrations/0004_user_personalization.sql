-- Onboarding + UI personalization.
--
-- channel.accent_color was added in an earlier change-set on prod, so we
-- only ADD it here defensively (IF NOT EXISTS) for fresh environments.
--
-- Adds to user_profile:
--   * oshi_channel_id    — viewer's picked favourite ("oshi"). Distinct from
--                           user_favorite (many-to-many).
--   * accent_color       — user-picked UI accent (hex). NULL = default
--                           花芽すみれ blue.
--   * theme_preference   — 'dark' | 'light'. Mirrors the cookie so the
--                           server can reconstruct the right palette even
--                           if cookies are wiped.
--   * onboarded_at       — NULL means the welcome flow hasn't been
--                           completed yet. Existing users are backfilled
--                           to NOW() so they don't get re-prompted.

ALTER TABLE channel
  ADD COLUMN IF NOT EXISTS accent_color text;

ALTER TABLE user_profile
  ADD COLUMN IF NOT EXISTS oshi_channel_id   uuid REFERENCES channel(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS accent_color      text,
  ADD COLUMN IF NOT EXISTS theme_preference  text NOT NULL DEFAULT 'dark',
  ADD COLUMN IF NOT EXISTS onboarded_at      timestamp with time zone;

UPDATE user_profile SET onboarded_at = now() WHERE onboarded_at IS NULL;

CREATE INDEX IF NOT EXISTS user_profile_oshi_channel_idx ON user_profile (oshi_channel_id);
