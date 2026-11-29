-- Preserve clip-language evidence and allow automatic channel verdicts to be
-- recomputed. `clip_video.language` remains the effective per-video override;
-- the detected_* columns retain the classifier output even when the clip
-- inherits its channel language.

ALTER TABLE clip_channel
  ADD COLUMN IF NOT EXISTS language_confidence real,
  ADD COLUMN IF NOT EXISTS language_classifier_version text;

ALTER TABLE clip_channel
  DROP CONSTRAINT IF EXISTS clip_channel_language_source_check,
  DROP CONSTRAINT IF EXISTS clip_channel_language_confidence_check;

ALTER TABLE clip_channel
  ADD CONSTRAINT clip_channel_language_source_check
    CHECK (language_source IS NULL OR language_source IN ('metadata', 'model', 'heuristic', 'manual'));

ALTER TABLE clip_channel
  ADD CONSTRAINT clip_channel_language_confidence_check
    CHECK (language_confidence IS NULL OR (language_confidence >= 0 AND language_confidence <= 1));

ALTER TABLE clip_video
  ADD COLUMN IF NOT EXISTS metadata_language text,
  ADD COLUMN IF NOT EXISTS audio_language text,
  ADD COLUMN IF NOT EXISTS detected_language text,
  ADD COLUMN IF NOT EXISTS detected_language_source text,
  ADD COLUMN IF NOT EXISTS language_confidence real,
  ADD COLUMN IF NOT EXISTS language_classifier_version text;

ALTER TABLE clip_video
  DROP CONSTRAINT IF EXISTS clip_video_detected_language_check,
  DROP CONSTRAINT IF EXISTS clip_video_detected_language_source_check,
  DROP CONSTRAINT IF EXISTS clip_video_language_confidence_check;

ALTER TABLE clip_video
  ADD CONSTRAINT clip_video_detected_language_check
    CHECK (detected_language IS NULL OR detected_language IN ('zh-Hant', 'zh-Hans', 'en', 'ja', 'ko', 'other')),
  ADD CONSTRAINT clip_video_detected_language_source_check
    CHECK (detected_language_source IS NULL OR detected_language_source IN ('metadata', 'model', 'heuristic', 'manual')),
  ADD CONSTRAINT clip_video_language_confidence_check
    CHECK (language_confidence IS NULL OR (language_confidence >= 0 AND language_confidence <= 1));
