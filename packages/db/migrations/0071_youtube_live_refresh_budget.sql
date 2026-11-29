-- Hand-apply before deploying the YouTube live-collaborator refresh fix.
-- One private row, reused on each Pacific quota day; no historical growth.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
CREATE TABLE IF NOT EXISTS public.youtube_live_refresh_budget (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  usage_date date NOT NULL,
  units_reserved integer NOT NULL CHECK (units_reserved BETWEEN 0 AND 300),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.youtube_live_refresh_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.youtube_live_refresh_budget FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grok_second_pass') THEN
    REVOKE ALL ON public.youtube_live_refresh_budget FROM grok_second_pass;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'subtitle_runner') THEN
    REVOKE ALL ON public.youtube_live_refresh_budget FROM subtitle_runner;
  END IF;
END $$;
COMMIT;
