-- Owner-approved live-page budget: 5,000 reserved units per Pacific day.
-- Apply after 0071 and before deploying the updated worker. Preserve usage.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
ALTER TABLE public.youtube_live_refresh_budget
  DROP CONSTRAINT IF EXISTS youtube_live_refresh_budget_units_reserved_check;
ALTER TABLE public.youtube_live_refresh_budget
  ADD CONSTRAINT youtube_live_refresh_budget_units_reserved_check
  CHECK (units_reserved BETWEEN 0 AND 5000);
COMMIT;
