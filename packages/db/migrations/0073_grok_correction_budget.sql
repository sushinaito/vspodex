-- Durable independent correction allowances. Reapplying never resets usage.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
CREATE TABLE IF NOT EXISTS public.grok_correction_budget (
  bucket text PRIMARY KEY CHECK (bucket IN ('capabilities','snapshots','corrections','rows')),
  hour_start timestamptz NOT NULL,
  day_start date NOT NULL,
  hour_used integer NOT NULL DEFAULT 0 CHECK (hour_used >= 0),
  day_used integer NOT NULL DEFAULT 0 CHECK (day_used >= 0)
);
ALTER TABLE public.grok_correction_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.grok_correction_budget FROM PUBLIC, anon, authenticated;
INSERT INTO public.grok_correction_budget(bucket,hour_start,day_start)
SELECT bucket, date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
  (now() AT TIME ZONE 'UTC')::date
FROM unnest(ARRAY['capabilities','snapshots','corrections','rows']) AS bucket
ON CONFLICT (bucket) DO NOTHING;

CREATE OR REPLACE FUNCTION public.admit_grok_correction(p_tool text, p_units integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
SET statement_timeout = '3s' SET lock_timeout = '500ms'
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_hour timestamptz := date_trunc('hour', v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_day date := (v_now AT TIME ZONE 'UTC')::date;
  v_bucket text;
  r record;
  v_count integer;
  v_need integer;
  v_hour_cap integer;
  v_day_cap integer;
  v_hour_used integer;
  v_day_used integer;
  v_retry timestamptz;
  v_latest timestamptz;
  v_denial jsonb;
  v_period text;
  v_limit integer;
  v_remaining integer;
BEGIN
  v_bucket := CASE p_tool WHEN 'review_capabilities' THEN 'capabilities'
    WHEN 'review_snapshot' THEN 'snapshots'
    WHEN 'review_classification' THEN 'corrections'
    WHEN 'review_collaborator' THEN 'corrections'
    WHEN 'review_event_membership' THEN 'corrections'
    WHEN 'review_create_event' THEN 'corrections' ELSE NULL END;
  IF v_bucket IS NULL OR p_units IS NULL OR
    (v_bucket <> 'corrections' AND p_units <> 0) OR
    (v_bucket = 'corrections' AND p_tool <> 'review_create_event' AND p_units <> 1) OR
    (p_tool = 'review_create_event' AND p_units NOT BETWEEN 2 AND 17) THEN
    RAISE EXCEPTION 'Invalid correction admission' USING ERRCODE='22023';
  END IF;
  -- Deterministic locks serialize independent instances and multi-row charges.
  PERFORM bucket FROM public.grok_correction_budget ORDER BY bucket FOR UPDATE;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 4 THEN RAISE EXCEPTION 'Correction budget unavailable'; END IF;
  FOR r IN SELECT * FROM public.grok_correction_budget
    WHERE bucket = v_bucket OR (bucket = 'rows' AND p_units > 0) ORDER BY bucket
  LOOP
    v_need := CASE WHEN r.bucket = 'rows' THEN p_units ELSE 1 END;
    v_hour_cap := CASE r.bucket WHEN 'capabilities' THEN 8 WHEN 'snapshots' THEN 64 ELSE 32 END;
    v_day_cap := CASE r.bucket WHEN 'capabilities' THEN 64 WHEN 'rows' THEN 768 ELSE 256 END;
    v_hour_used := CASE WHEN r.hour_start < v_hour THEN 0 ELSE r.hour_used END;
    v_day_used := CASE WHEN r.day_start < v_day THEN 0 ELSE r.day_used END;
    v_retry := NULL;
    IF r.day_start > v_day OR v_day_used + v_need > v_day_cap THEN
      v_retry := (greatest(r.day_start,v_day) + 1)::timestamp AT TIME ZONE 'UTC';
      v_period := 'day'; v_limit := v_day_cap; v_remaining := greatest(0,v_day_cap-v_day_used);
    ELSIF r.hour_start > v_hour OR v_hour_used + v_need > v_hour_cap THEN
      v_retry := greatest(r.hour_start,v_hour) + interval '1 hour';
      v_period := 'hour'; v_limit := v_hour_cap; v_remaining := greatest(0,v_hour_cap-v_hour_used);
    END IF;
    IF v_retry IS NOT NULL AND (v_latest IS NULL OR v_retry > v_latest) THEN
      v_latest := v_retry;
      v_denial := jsonb_build_object('admitted',false,'bucket',r.bucket,'period',v_period,
        'limit',v_limit,'remaining',v_remaining,'required',v_need,
        'retryAt',to_char(v_retry AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'));
    END IF;
  END LOOP;
  IF v_denial IS NOT NULL THEN RETURN v_denial; END IF;
  UPDATE public.grok_correction_budget
  SET hour_used = CASE WHEN hour_start < v_hour THEN 0 ELSE hour_used END
      + CASE WHEN bucket = 'rows' THEN p_units ELSE 1 END,
    day_used = CASE WHEN day_start < v_day THEN 0 ELSE day_used END
      + CASE WHEN bucket = 'rows' THEN p_units ELSE 1 END,
    hour_start = v_hour, day_start = v_day
  WHERE bucket = v_bucket OR (bucket = 'rows' AND p_units > 0);
  RETURN jsonb_build_object('admitted',true,'policy','durable-separate-v1');
END;
$$;
REVOKE ALL ON FUNCTION public.admit_grok_correction(text,integer) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='grok_bot_corrections') THEN
    GRANT SELECT, UPDATE (hour_start,day_start,hour_used,day_used)
      ON public.grok_correction_budget TO grok_bot_corrections;
    GRANT EXECUTE ON FUNCTION public.admit_grok_correction(text,integer) TO grok_bot_corrections;
  END IF;
END $$;
COMMIT;
