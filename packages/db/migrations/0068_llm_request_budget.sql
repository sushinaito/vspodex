-- Hand-apply before deploying the worker's per-HTTP admission check.
-- Reuses one private row per configured model; no historical usage table.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
CREATE TABLE IF NOT EXISTS public.llm_request_budget (
  model text PRIMARY KEY,
  usage_date date NOT NULL,
  requests_reserved integer NOT NULL CHECK (requests_reserved >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.llm_request_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.llm_request_budget FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grok_second_pass') THEN
    REVOKE ALL ON public.llm_request_budget FROM grok_second_pass;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'subtitle_runner') THEN
    REVOKE ALL ON public.llm_request_budget FROM subtitle_runner;
  END IF;
END $$;
-- An empty ledger starts counting with the first admitted HTTP attempt. Unknown
-- earlier usage is not evidence that a provider's daily allowance was spent.
-- On a mid-day cutover, reconcile a conservative baseline from provider usage
-- before starting the worker; do not fabricate full counters. Reapplying this
-- file never resets live usage. The original September 12 full seeds require
-- a separate exact-match operational correction (see classifier recovery note).
COMMIT;
