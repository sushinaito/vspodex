-- M9 phase 1.5: unify the BGM picker with the discography catalog.
--
-- Before: /music BGM picker reads music_track (admin-curated, separate from
-- the catalog). /songs reads performance (the catalog with review_status).
-- The split forced admins to curate two surfaces, and approved performances
-- never appeared in the picker.
--
-- After: /music reads `performance` directly. user_music_preference now
-- references performance(id). music_track is dropped — its only purpose
-- was as an admin-curated subset, but the catalog admin already does
-- approval gating via review_status='approved'.
--
-- Safety: both tables are empty in prod at migration time. The UPDATE …
-- SET … = NULL guards against any user_music_preference rows that
-- somehow point at music_track UUIDs (none exist, but defensive).

-- 1. Null out any references to music_track before dropping it.
UPDATE user_music_preference
SET music_track_id = NULL
WHERE music_track_id IS NOT NULL;

-- 2. Drop the FK constraint on music_track_id so we can rename + repoint.
ALTER TABLE user_music_preference
  DROP CONSTRAINT IF EXISTS user_music_preference_music_track_id_fkey;

-- 3. Rename the column to reflect what it now references.
ALTER TABLE user_music_preference
  RENAME COLUMN music_track_id TO performance_id;

-- 4. Add the new FK pointing at performance(id). ON DELETE SET NULL so a
--    performance going away doesn't delete the user's autoplay setting.
ALTER TABLE user_music_preference
  ADD CONSTRAINT user_music_preference_performance_id_fkey
  FOREIGN KEY (performance_id)
  REFERENCES performance(id)
  ON DELETE SET NULL;

-- 5. Replace the secondary index on the renamed column.
DROP INDEX IF EXISTS user_music_preference_track_idx;
CREATE INDEX IF NOT EXISTS user_music_preference_performance_idx
  ON user_music_preference USING btree (performance_id);

-- 6. Drop music_track. RLS policies / indexes go with the table.
DROP TABLE IF EXISTS music_track;
