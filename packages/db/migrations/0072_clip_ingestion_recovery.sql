-- Apply before web/worker code. No backfill or invented verification state.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
-- Keep protocol bookkeeping separate: ALTERing busy roster tables requires an
-- exclusive lock even for nullable columns. This registry needs no such lock.
CREATE TABLE IF NOT EXISTS public.websub_subscription (
  callback_kind text NOT NULL CHECK (callback_kind IN ('youtube', 'clips')),
  platform_channel_id text NOT NULL,
  topic text NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (callback_kind, platform_channel_id)
);
ALTER TABLE public.websub_subscription ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.websub_subscription FROM PUBLIC, anon, authenticated;

-- One private reusable row; retries reserve units before HTTP, never refunded.
CREATE TABLE IF NOT EXISTS public.clip_rss_fallback_budget (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  usage_date date NOT NULL,
  units_reserved integer NOT NULL CHECK (units_reserved BETWEEN 0 AND 300),
  sweep_units_reserved integer NOT NULL CHECK (sweep_units_reserved BETWEEN 0 AND 100),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (sweep_units_reserved <= units_reserved)
);
ALTER TABLE public.clip_rss_fallback_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.clip_rss_fallback_budget FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grok_second_pass') THEN
    REVOKE ALL ON public.clip_rss_fallback_budget FROM grok_second_pass;
    REVOKE ALL ON public.websub_subscription FROM grok_second_pass;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'subtitle_runner') THEN
    REVOKE ALL ON public.clip_rss_fallback_budget FROM subtitle_runner;
    REVOKE ALL ON public.websub_subscription FROM subtitle_runner;
  END IF;
END $$;
COMMIT;
