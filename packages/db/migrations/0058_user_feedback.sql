-- Signed-in product feedback. Bounded text storage for operator review.
--
-- Writes go through the web app's server-only postgres connection. PostgREST
-- roles get no access even if default grants drift. The grok_second_pass
-- role is BYPASSRLS and must not read user-linked rows (same class as
-- stream_note / subtitle_cue_feedback).
--
-- Apply before deploying the settings form / admin inbox. Idempotent.

CREATE TABLE IF NOT EXISTS public.user_feedback (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES public.user_profile(id) ON DELETE CASCADE,
  category    text        NOT NULL,
  body        text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_feedback_category_check
    CHECK (category IN ('bug', 'idea', 'other')),
  CONSTRAINT user_feedback_body_not_empty_check
    CHECK (length(trim(body)) > 0),
  CONSTRAINT user_feedback_body_length_check
    CHECK (length(body) <= 2000)
);

CREATE INDEX IF NOT EXISTS user_feedback_user_created_at_idx
  ON public.user_feedback (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS user_feedback_created_at_idx
  ON public.user_feedback (created_at DESC);

ALTER TABLE public.user_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_feedback FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grok_second_pass') THEN
    REVOKE ALL ON public.user_feedback FROM grok_second_pass;
  END IF;
END $$;
