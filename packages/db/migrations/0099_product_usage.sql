-- Apply manually before web deployment. Additive; no historical backfill.
BEGIN;
CREATE TABLE IF NOT EXISTS public.product_usage_control (
  scope text PRIMARY KEY CHECK (scope IN ('production','preview')),
  started_at timestamptz
);
INSERT INTO public.product_usage_control(scope) VALUES ('production'),('preview') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.product_usage_day (
  scope text NOT NULL REFERENCES public.product_usage_control(scope),
  day date NOT NULL,
  batches integer NOT NULL DEFAULT 0 CHECK (batches BETWEEN 0 AND 3000),
  identities integer NOT NULL DEFAULT 0 CHECK (identities BETWEEN 0 AND 1000),
  capped boolean NOT NULL DEFAULT false,
  partial boolean NOT NULL DEFAULT false,
  PRIMARY KEY(scope,day)
);
CREATE TABLE IF NOT EXISTS public.product_usage_daily (
  scope text NOT NULL,
  day date NOT NULL,
  subject uuid NOT NULL,
  account boolean NOT NULL,
  exposed integer NOT NULL DEFAULT 0 CHECK (exposed BETWEEN 0 AND 127),
  attempted integer NOT NULL DEFAULT 0 CHECK (attempted BETWEEN 0 AND 127),
  succeeded integer NOT NULL DEFAULT 0 CHECK (succeeded BETWEEN 0 AND 127),
  failed integer NOT NULL DEFAULT 0 CHECK (failed BETWEEN 0 AND 127),
  engaged boolean NOT NULL DEFAULT false,
  PRIMARY KEY(scope,day,account,subject),
  FOREIGN KEY(scope,day) REFERENCES public.product_usage_day(scope,day) ON DELETE CASCADE
);
ALTER TABLE public.product_usage_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_usage_day ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_usage_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_usage_control,public.product_usage_day,public.product_usage_daily FROM PUBLIC,anon,authenticated;

-- One transaction serializes admission and monotonic OR updates. Duplicate
-- deliveries cannot inflate user-day counts. No raw events/content retained.
CREATE OR REPLACE FUNCTION public.record_product_usage(
  p_scope text,p_day date,p_subject uuid,p_account boolean,
  p_exposed integer,p_attempted integer,p_succeeded integer,p_failed integer,
  p_engaged boolean,p_limited boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public SET lock_timeout='500ms' SET statement_timeout='3s' AS $$
DECLARE d date := (clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date;
  b public.product_usage_day; fresh boolean; exists_subject boolean;
  batch_limit integer; identity_limit integer;
BEGIN
  IF p_scope IS NULL OR p_scope NOT IN ('production','preview') OR p_day IS DISTINCT FROM d
    OR p_subject IS NULL OR p_account IS NULL OR p_engaged IS NULL OR p_limited IS NULL
    OR p_exposed IS NULL OR p_exposed NOT BETWEEN 0 AND 127
    OR p_attempted IS NULL OR p_attempted NOT BETWEEN 0 AND 127
    OR p_succeeded IS NULL OR p_succeeded NOT BETWEEN 0 AND 127
    OR p_failed IS NULL OR p_failed NOT BETWEEN 0 AND 127 THEN RETURN false; END IF;
  batch_limit:=CASE WHEN p_scope='production' THEN 3000 ELSE 75 END;
  identity_limit:=CASE WHEN p_scope='production' THEN 1000 ELSE 50 END;
  -- The control row also serializes first-day retention/storage checks.
  PERFORM 1 FROM public.product_usage_control WHERE scope=p_scope FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.product_usage_day(scope,day) VALUES(p_scope,d) ON CONFLICT DO NOTHING;
  fresh:=FOUND;
  IF fresh THEN
    DELETE FROM public.product_usage_day WHERE scope=p_scope AND day<d-30;
    UPDATE public.product_usage_control SET started_at=coalesce(started_at,clock_timestamp()) WHERE scope=p_scope;
    IF pg_total_relation_size('public.product_usage_daily')>=16777216
      OR pg_database_size(current_database())>=480000000 THEN
      UPDATE public.product_usage_day SET capped=true WHERE scope=p_scope AND day=d;
    END IF;
  END IF;
  SELECT * INTO STRICT b FROM public.product_usage_day WHERE scope=p_scope AND day=d FOR UPDATE;
  IF b.capped OR b.batches>=batch_limit THEN RETURN false; END IF;
  SELECT EXISTS(SELECT 1 FROM public.product_usage_daily WHERE scope=p_scope AND day=d
    AND account=p_account AND subject=p_subject) INTO exists_subject;
  IF NOT exists_subject AND b.identities>=identity_limit THEN
    UPDATE public.product_usage_day SET capped=true WHERE scope=p_scope AND day=d;
    RETURN false;
  END IF;
  INSERT INTO public.product_usage_daily(scope,day,subject,account,exposed,attempted,succeeded,failed,engaged)
    VALUES(p_scope,d,p_subject,p_account,p_exposed|p_attempted|p_succeeded|p_failed,
      p_attempted|p_succeeded|p_failed,p_succeeded,p_failed,p_engaged OR p_succeeded>0)
  ON CONFLICT(scope,day,account,subject) DO UPDATE SET
    exposed=product_usage_daily.exposed|EXCLUDED.exposed,
    attempted=product_usage_daily.attempted|EXCLUDED.attempted,
    succeeded=product_usage_daily.succeeded|EXCLUDED.succeeded,
    failed=product_usage_daily.failed|EXCLUDED.failed,
    engaged=product_usage_daily.engaged OR EXCLUDED.engaged;
  UPDATE public.product_usage_day SET batches=b.batches+1,
    identities=b.identities+CASE WHEN exists_subject THEN 0 ELSE 1 END,
    partial=b.partial OR p_limited,
    capped=b.batches+1>=batch_limit
    WHERE scope=p_scope AND day=d;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.record_product_usage(text,date,uuid,boolean,integer,integer,integer,integer,boolean,boolean) FROM PUBLIC,anon,authenticated;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.product_usage_control,public.product_usage_day,public.product_usage_daily FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.record_product_usage(text,date,uuid,boolean,integer,integer,integer,integer,boolean,boolean) FROM %I',r);
    END IF;
  END LOOP;
END $$;
COMMIT;
