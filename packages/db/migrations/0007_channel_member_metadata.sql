-- M9: Member-level metadata on the `channel` table.
-- All columns nullable so non-member channels (added via /admin) keep working.
-- Populated for VSpo members by `worker run seed-vspo`.

ALTER TABLE channel
  ADD COLUMN IF NOT EXISTS accent_color    text,
  ADD COLUMN IF NOT EXISTS generation      text,
  ADD COLUMN IF NOT EXISTS legacy_team     text,
  ADD COLUMN IF NOT EXISTS debut_date      text,
  ADD COLUMN IF NOT EXISTS birthday        text,
  ADD COLUMN IF NOT EXISTS x_handle        text,
  ADD COLUMN IF NOT EXISTS signature_games text[],
  ADD COLUMN IF NOT EXISTS aliases         text[];
