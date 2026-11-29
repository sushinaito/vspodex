-- subtitle_track: pre-generated translated subtitle cues for the watch page
-- rail (SUBTITLE_SOURCE=asr pipeline, PR #677/#678).
--
-- RETROACTIVE: this table has existed in production since 2026-08-03 — it was
-- created by hand and never committed as a migration, so any database rebuilt
-- from this directory (local dev, preview branch, recovery) was missing it.
-- Shape verified against production information_schema on 2026-08-21;
-- applying this file to production is a no-op.
--
-- RLS matches production: enabled with no policies (deny-all for non-bypass
-- roles; the app reads through the bypassrls Drizzle role, and the local
-- subtitle runner writes through the direct connection).

CREATE TABLE IF NOT EXISTS public.subtitle_track (
  platform          text NOT NULL,
  platform_video_id text NOT NULL,
  target_lang       text NOT NULL DEFAULT 'zh-Hant',
  source_lang       text NOT NULL,
  model             text NOT NULL,
  cues              jsonb NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, platform_video_id, target_lang)
);

ALTER TABLE public.subtitle_track ENABLE ROW LEVEL SECURITY;
