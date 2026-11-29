-- Add fanmark column to `channel`. Fanmark is a small emoji/symbol that
-- represents a VTuber's fan community (e.g. ☪🐾 for Shinomiya Runa).
-- Nullable; non-VSpo channels and members without a declared fanmark stay null.

ALTER TABLE channel
  ADD COLUMN IF NOT EXISTS fanmark text;
