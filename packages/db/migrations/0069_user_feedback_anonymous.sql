-- Anonymous product feedback. The sidebar dialog lets signed-out visitors
-- submit, so user_id becomes optional; anonymous rows carry a keyed hash of
-- the client IP for the per-sender ceiling instead. The context columns are
-- bounded, never rendered on public pages, and stay off the grok review role
-- (0058 already revoked the table from PostgREST roles and grok_second_pass).
--
-- Additive and idempotent. The 0058-era action keeps working before and after.

ALTER TABLE public.user_feedback ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.user_feedback
  ADD COLUMN IF NOT EXISTS ip_hash    text,
  ADD COLUMN IF NOT EXISTS page_path  text,
  ADD COLUMN IF NOT EXISTS user_agent text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_feedback_sender_check') THEN
    ALTER TABLE public.user_feedback ADD CONSTRAINT user_feedback_sender_check
      CHECK (user_id IS NOT NULL OR ip_hash IS NOT NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_feedback_ip_hash_length_check') THEN
    ALTER TABLE public.user_feedback ADD CONSTRAINT user_feedback_ip_hash_length_check
      CHECK (ip_hash IS NULL OR length(ip_hash) <= 64);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_feedback_page_path_length_check') THEN
    ALTER TABLE public.user_feedback ADD CONSTRAINT user_feedback_page_path_length_check
      CHECK (page_path IS NULL OR length(page_path) <= 512);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_feedback_user_agent_length_check') THEN
    ALTER TABLE public.user_feedback ADD CONSTRAINT user_feedback_user_agent_length_check
      CHECK (user_agent IS NULL OR length(user_agent) <= 256);
  END IF;
END $$;

-- Per-sender ceiling for anonymous rows.
CREATE INDEX IF NOT EXISTS user_feedback_ip_hash_created_at_idx
  ON public.user_feedback (ip_hash, created_at DESC)
  WHERE ip_hash IS NOT NULL;

-- Rolling-day anonymous ceiling.
CREATE INDEX IF NOT EXISTS user_feedback_anon_created_at_idx
  ON public.user_feedback (created_at DESC)
  WHERE user_id IS NULL;
