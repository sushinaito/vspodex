-- Apply before the partitioned worker. Existing reserve_external_refresh callers
-- retain 512/48 ceilings; only reserve_external_twitch admits the new limits.
-- Do not reset counters, including on replay or rollback.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
ALTER TABLE public.external_live_control DROP CONSTRAINT IF EXISTS external_live_control_twitch_requests_check;
ALTER TABLE public.external_live_control ADD CONSTRAINT external_live_control_twitch_requests_check
  CHECK(twitch_requests BETWEEN 0 AND 4096);
-- 0084 references both columns, so PostgreSQL names its check at table level.
ALTER TABLE public.external_refresh_viewer_budget DROP CONSTRAINT IF EXISTS external_refresh_viewer_budget_check;
ALTER TABLE public.external_refresh_viewer_budget DROP CONSTRAINT IF EXISTS external_refresh_viewer_budget_units_reserved_check;
ALTER TABLE public.external_refresh_viewer_budget ADD CONSTRAINT external_refresh_viewer_budget_units_reserved_check
  CHECK(units_reserved>=0 AND units_reserved<=CASE WHEN platform='youtube' THEN 500 ELSE 256 END);
CREATE TABLE IF NOT EXISTS public.external_twitch_archive_budget (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  usage_date date NOT NULL,
  units_reserved integer NOT NULL CHECK(units_reserved BETWEEN 0 AND 512)
);
ALTER TABLE public.external_twitch_archive_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.external_twitch_archive_budget FROM PUBLIC,anon,authenticated;

-- Four pessimistic HTTP attempts: OAuth, Helix, refreshed OAuth, one 401 retry.
-- Archive lookups always debit archive; archive-only companion status reads do
-- too. Viewer archives debit both subsets. Lock viewer before total, matching
-- legacy admission, so rolling deployments cannot invert ledger lock ordering.
CREATE OR REPLACE FUNCTION public.reserve_external_twitch(p_units integer,p_viewer boolean,p_archive boolean)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE d date := (now() AT TIME ZONE 'UTC')::date; admitted boolean; reason text;
BEGIN
  IF p_units IS DISTINCT FROM 4 OR p_viewer IS NULL OR p_archive IS NULL THEN RETURN 'invalid'; END IF;
  BEGIN
    IF p_viewer THEN
      INSERT INTO external_refresh_viewer_budget AS b VALUES('twitch',d,p_units)
      ON CONFLICT(platform) DO UPDATE SET usage_date=d,
        units_reserved=CASE WHEN b.usage_date<d THEN p_units ELSE b.units_reserved+p_units END
      WHERE b.usage_date<d OR (b.usage_date=d AND b.units_reserved+p_units<=256)
      RETURNING true INTO admitted;
      IF NOT COALESCE(admitted,false) THEN
        reason:='viewer'; RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Twitch reservation denied';
      END IF;
    END IF;
    IF p_archive THEN
      INSERT INTO external_twitch_archive_budget AS b VALUES(true,d,p_units)
      ON CONFLICT(id) DO UPDATE SET usage_date=d,
        units_reserved=CASE WHEN b.usage_date<d THEN p_units ELSE b.units_reserved+p_units END
      WHERE b.usage_date<d OR (b.usage_date=d AND b.units_reserved+p_units<=512)
      RETURNING true INTO admitted;
      IF NOT COALESCE(admitted,false) THEN
        reason:='archive'; RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Twitch reservation denied';
      END IF;
    END IF;
    UPDATE external_live_control SET twitch_day=d,
      twitch_requests=CASE WHEN twitch_day<d THEN p_units ELSE twitch_requests+p_units END
      WHERE id AND enabled AND (twitch_day<d OR (twitch_day=d AND twitch_requests+p_units<=4096))
      RETURNING true INTO admitted;
    IF NOT COALESCE(admitted,false) THEN
      reason:=CASE WHEN EXISTS(SELECT 1 FROM external_live_control WHERE id AND enabled) THEN 'total' ELSE 'disabled' END;
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Twitch reservation denied';
    END IF;
    RETURN 'admitted';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN reason; -- rollback ALL subset debits
  END;
END $fn$;
REVOKE ALL ON FUNCTION public.reserve_external_twitch(integer,boolean,boolean) FROM PUBLIC,anon,authenticated;
DO $roles$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.external_twitch_archive_budget FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.reserve_external_twitch(integer,boolean,boolean) FROM %I',r);
    END IF;
  END LOOP;
END $roles$;
COMMIT;
