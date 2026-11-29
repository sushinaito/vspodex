-- Japanese ASR source documents, separate from translated subtitle_track.
-- No application reader or automatic translation job consumes this table.
BEGIN;
CREATE TABLE IF NOT EXISTS public.subtitle_transcript (
  platform text NOT NULL CHECK (platform = 'youtube'),
  platform_video_id text NOT NULL CHECK (platform_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  source_lang text NOT NULL CHECK (source_lang = 'ja'),
  model text NOT NULL,
  document jsonb NOT NULL,
  source_file_sha256 text NOT NULL CHECK (source_file_sha256 ~ '^[0-9a-f]{64}$'),
  source_bytes integer NOT NULL CHECK (source_bytes BETWEEN 1 AND 8388608),
  audio_duration_ms integer NOT NULL CHECK (audio_duration_ms BETWEEN 1 AND 86400000),
  cue_count integer NOT NULL CHECK (cue_count BETWEEN 1 AND 50000),
  batch_id text NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, platform_video_id, source_lang),
  CONSTRAINT subtitle_transcript_document_check CHECK (
    jsonb_typeof(document) = 'object'
    AND document ? 'events'
    AND jsonb_typeof(document->'events') = 'array'
    AND jsonb_array_length(document->'events') = cue_count
    AND octet_length(document::text) <= 8388608
  )
);
ALTER TABLE public.subtitle_transcript ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subtitle_transcript FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.subtitle_transcript IS
  'Untranslated local ASR source documents. Administrative ingestion only; not published subtitle tracks.';
COMMIT;
