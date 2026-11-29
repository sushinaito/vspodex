-- Immutable subtitle revisions + structured, authenticated cue feedback.
--
-- The subtitle API is cached for 7 days plus 1 day stale-while-revalidate.
-- A viewer may therefore report a superseded payload long after a manual
-- re-backfill. Each published track receives a UUID revision; old payloads
-- remain resolvable in subtitle_track_revision for 9 days, and the feedback
-- row snapshots the exact server-owned cue text/model it matched.
--
-- Apply after 0053_stream_hidden_reason.sql and before deploying the feedback
-- UI/action or the revised publisher.

ALTER TABLE public.subtitle_track
  ADD COLUMN IF NOT EXISTS revision uuid;
--> statement-breakpoint

UPDATE public.subtitle_track
SET revision = gen_random_uuid()
WHERE revision IS NULL;
--> statement-breakpoint

ALTER TABLE public.subtitle_track
  ALTER COLUMN revision SET DEFAULT gen_random_uuid(),
  ALTER COLUMN revision SET NOT NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.subtitle_track_revision (
  platform           text        NOT NULL,
  platform_video_id  text        NOT NULL,
  target_lang        text        NOT NULL,
  revision           uuid        NOT NULL,
  source_lang        text        NOT NULL,
  model              text        NOT NULL,
  cues               jsonb       NOT NULL,
  superseded_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, platform_video_id, target_lang, revision)
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS subtitle_track_revision_superseded_at_idx
  ON public.subtitle_track_revision (superseded_at);
--> statement-breakpoint

ALTER TABLE public.subtitle_track_revision ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subtitle_track_revision FROM PUBLIC, anon, authenticated;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS public.subtitle_cue_feedback (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL REFERENCES public.user_profile(id) ON DELETE CASCADE,
  platform           text        NOT NULL,
  platform_video_id  text        NOT NULL,
  target_lang        text        NOT NULL,
  track_revision     uuid        NOT NULL,
  source_lang        text        NOT NULL,
  model              text        NOT NULL,
  cue_start_ms       integer     NOT NULL,
  cue_end_ms         integer     NOT NULL,
  source_text        text        NOT NULL,
  translated_text    text        NOT NULL,
  reason             text        NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT subtitle_cue_feedback_platform_check
    CHECK (platform IN ('youtube', 'twitch')),
  CONSTRAINT subtitle_cue_feedback_reason_check
    CHECK (reason IN ('transcription', 'translation', 'name_or_term', 'missing_or_extra', 'timing')),
  CONSTRAINT subtitle_cue_feedback_time_check
    CHECK (cue_start_ms >= 0 AND cue_end_ms > cue_start_ms)
);
--> statement-breakpoint

-- Compatibility if the earlier draft migration was applied manually before
-- this corrected version. Legacy rows map to the then-current revision; their
-- already-snapshotted cue text remains authoritative even if no track exists.
ALTER TABLE public.subtitle_cue_feedback
  ADD COLUMN IF NOT EXISTS track_revision uuid;
--> statement-breakpoint

UPDATE public.subtitle_cue_feedback AS feedback
SET track_revision = COALESCE(
  (
    SELECT track.revision
    FROM public.subtitle_track AS track
    WHERE track.platform = feedback.platform
      AND track.platform_video_id = feedback.platform_video_id
      AND track.target_lang = feedback.target_lang
  ),
  gen_random_uuid()
)
WHERE feedback.track_revision IS NULL;
--> statement-breakpoint

ALTER TABLE public.subtitle_cue_feedback
  ALTER COLUMN track_revision SET NOT NULL;
--> statement-breakpoint

DROP INDEX IF EXISTS public.subtitle_cue_feedback_user_cue_reason_idx;
CREATE UNIQUE INDEX subtitle_cue_feedback_user_cue_reason_idx
  ON public.subtitle_cue_feedback
    (user_id, platform, platform_video_id, target_lang, track_revision,
     cue_start_ms, cue_end_ms, reason);
--> statement-breakpoint

DROP INDEX IF EXISTS public.subtitle_cue_feedback_track_cue_idx;
CREATE INDEX subtitle_cue_feedback_track_cue_idx
  ON public.subtitle_cue_feedback
    (platform, platform_video_id, target_lang, track_revision, cue_start_ms);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS subtitle_cue_feedback_created_at_idx
  ON public.subtitle_cue_feedback (created_at DESC);
--> statement-breakpoint

-- The app writes through its server-only Drizzle connection. PostgREST roles
-- get no direct access to user-linked feedback, even if default grants drift.
ALTER TABLE public.subtitle_cue_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subtitle_cue_feedback FROM PUBLIC, anon, authenticated;
