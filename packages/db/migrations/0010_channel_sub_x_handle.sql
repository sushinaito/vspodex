-- Add sub_x_handle column to `channel`. Many VSpo members maintain a
-- secondary X (Twitter) account in addition to their main one (often a
-- "gaming" or "sub" handle). Nullable; members without a sub stay null.

ALTER TABLE channel
  ADD COLUMN IF NOT EXISTS sub_x_handle text;
