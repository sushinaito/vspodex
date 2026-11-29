-- ai_subtitle_notice_ack_at: when the viewer acknowledged the AI-subtitle
-- accuracy notice (PR #721). NULL until they do; the watch page re-prompts
-- while it is NULL.
--
-- RETROACTIVE: the column shipped hand-applied on 2026-08-17 with no
-- migration file or runbook row. It sits on the auth hot path —
-- getSession() selects the whole user_profile row, so a database rebuilt
-- from this directory without the column made every route 500 with 42703.
-- Verified against production on 2026-08-21; applying this file to
-- production is a no-op.

ALTER TABLE public.user_profile
  ADD COLUMN IF NOT EXISTS ai_subtitle_notice_ack_at timestamptz;
