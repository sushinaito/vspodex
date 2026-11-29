-- Reserve comments inside, never on top of, the existing ordinary allowance.
-- Manual application before deploying the new worker budget reader.
-- Existing debits stay intact: earlier comments remain conservatively classified
-- as background on the migration day. The singleton still enforces 300/day.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='15s';
ALTER TABLE public.youtube_admission_day ADD COLUMN IF NOT EXISTS comments integer NOT NULL DEFAULT 0
  CHECK (comments BETWEEN 0 AND 300 AND comments<=ordinary);

CREATE OR REPLACE FUNCTION public.admit_youtube_request(
  p_bucket text,p_lane text,p_key_suffix text,p_daily_limit integer,
  p_expected_frame bigint DEFAULT NULL,p_reconcile boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public SET lock_timeout='400ms' SET statement_timeout='900ms'
AS $$
DECLARE
  t timestamptz:=clock_timestamp(); dates date[]; d date; billing_day date;
  ctl public.youtube_status_control; frame public.youtube_status_frame;
  attempts integer:=1; ceiling integer; background_ceiling integer;
  frame_id bigint; frame_deadline timestamptz; receipt jsonb; work jsonb:='[]';
  probe jsonb; overflow boolean:=false; next_cursor text:=''; units public.youtube_admission_day;
BEGIN
  IF p_bucket IS NULL OR p_bucket NOT IN ('ordinary','search') OR p_lane IS NULL
    OR p_lane NOT IN ('background','status','comments') OR p_key_suffix IS NULL OR length(p_key_suffix)<>6
    OR p_daily_limit IS NULL OR p_daily_limit<=0 OR p_daily_limit>60000
    OR (p_lane IN ('status','comments') AND p_bucket<>'ordinary') THEN RETURN NULL; END IF;
  dates:=public.youtube_charge_dates(t);
  FOREACH d IN ARRAY dates LOOP
    PERFORM pg_advisory_xact_lock(97001,(d-date '2000-01-01')::integer);
  END LOOP;
  SELECT * INTO ctl FROM public.youtube_status_control WHERE youtube_status_control.id FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF ctl.dispatch_paused THEN
    IF p_lane='status' THEN RETURN jsonb_build_object('mode',ctl.mode,'generation',ctl.generation,
      'enteredAt',ctl.entered_at,'paused',true,'work','[]'::jsonb); END IF;
    RETURN NULL;
  END IF;
  t:=clock_timestamp();
  IF public.youtube_charge_dates(t) IS DISTINCT FROM dates THEN
    RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='youtube admission date changed while locking';
  END IF;
  billing_day:=(t AT TIME ZONE 'America/Los_Angeles')::date;
  frame_deadline:=LEAST(t+interval '5 seconds',(billing_day+1)::timestamp AT TIME ZONE 'America/Los_Angeles');
  IF p_lane='status' THEN
    IF p_reconcile AND ctl.mode<>'maintenance' THEN RETURN NULL; END IF;
    IF ctl.mode='legacy' OR (ctl.mode='maintenance' AND NOT p_reconcile) THEN
      RETURN jsonb_build_object('mode',ctl.mode,'generation',ctl.generation,'enteredAt',ctl.entered_at,'work','[]'::jsonb);
    END IF;
    frame_id:=floor(extract(epoch FROM t)/30)::bigint;
    IF p_expected_frame IS DISTINCT FROM frame_id THEN RETURN NULL; END IF;
    IF ctl.mode='fallback' AND frame_id%10<>0 THEN
      RETURN jsonb_build_object('mode',ctl.mode,'generation',ctl.generation,'enteredAt',ctl.entered_at,'work','[]'::jsonb);
    END IF;
    frame_deadline:=to_timestamp(frame_id*30)+interval '10 seconds';
    IF t>=to_timestamp(frame_id*30)+interval '1 second' THEN RETURN NULL; END IF;
    SELECT * INTO frame FROM public.youtube_status_frame WHERE id FOR UPDATE;
    IF NOT FOUND OR frame.last_frame>=frame_id THEN RETURN NULL; END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_array(video,owner,state) ORDER BY wrapped,video),'[]'::jsonb)
      INTO probe FROM (
        SELECT s.platform_video_id AS video,l.platform_channel_id AS owner,
          CASE WHEN s.status='live' THEN 1 ELSE 0 END AS state,
          s.platform_video_id<=frame.cursor_video AS wrapped
        FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
        JOIN public.channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
        WHERE s.platform='youtube' AND s.status IN ('scheduled','live') AND NOT s.is_hidden
          AND c.is_active AND c.review_status='approved'
          AND s.platform_video_id ~ '^[A-Za-z0-9_-]{11}$'
          AND l.platform_channel_id ~ '^UC[A-Za-z0-9_-]{22}$'
        ORDER BY wrapped,s.platform_video_id LIMIT 101
      ) q;
    overflow:=jsonb_array_length(probe)>100;
    SELECT coalesce(jsonb_agg(value ORDER BY ord),'[]'::jsonb) INTO work
      FROM jsonb_array_elements(probe) WITH ORDINALITY AS e(value,ord) WHERE ord<=100;
    attempts:=ceil(jsonb_array_length(work)/50.0)::integer;
    IF overflow THEN next_cursor:=work->99->>0; END IF;
  END IF;
  IF ctl.strict_since IS NULL THEN
    IF ctl.mode<>'legacy' OR p_lane<>'background' THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('legacy',true,'bucket',p_bucket,'keySuffix',p_key_suffix,'attempts',1,
      'serverNowMs',extract(epoch FROM t)*1000,'expiresAtMs',extract(epoch FROM frame_deadline)*1000,
      'day',billing_day,'chargedDays','[]'::jsonb,'mode',ctl.mode,'generation',ctl.generation);
  END IF;
  IF billing_day<ctl.strict_since OR dates[1]<ctl.strict_since THEN RETURN NULL; END IF;
  ceiling:=LEAST(57000,floor(p_daily_limit*0.95)::integer);
  background_ceiling:=LEAST(50980,ceiling-6020);
  FOREACH d IN ARRAY dates LOOP
    INSERT INTO public.youtube_admission_day(usage_date) VALUES(d) ON CONFLICT DO NOTHING;
    IF FOUND THEN DELETE FROM public.youtube_admission_day WHERE usage_date<d-90; END IF;
    SELECT * INTO units FROM public.youtube_admission_day WHERE usage_date=d;
    IF (p_bucket='search' AND units.search+attempts>100)
      OR (p_bucket='ordinary' AND (units.ordinary+units.status+attempts>ceiling
        OR (p_lane IN ('background','comments') AND units.ordinary+attempts>background_ceiling)
        OR (p_lane='background' AND units.ordinary-units.comments+attempts>background_ceiling-300)
        OR (p_lane='comments' AND units.comments+attempts>300)
        OR (p_lane='status' AND units.status+attempts>6020))) THEN RETURN NULL; END IF;
  END LOOP;
  -- Recheck after candidate/row work, before debiting. Never authorize an old
  -- frame with a new ten-second allowance after waiting for a database slot.
  t:=clock_timestamp();
  IF public.youtube_charge_dates(t) IS DISTINCT FROM dates OR t>=frame_deadline THEN RETURN NULL; END IF;
  FOREACH d IN ARRAY dates LOOP
    UPDATE public.youtube_admission_day SET
      ordinary=ordinary+CASE WHEN p_bucket='ordinary' AND p_lane IN ('background','comments') THEN attempts ELSE 0 END,
      comments=comments+CASE WHEN p_lane='comments' THEN attempts ELSE 0 END,
      status=status+CASE WHEN p_lane='status' THEN attempts ELSE 0 END,
      search=search+CASE WHEN p_bucket='search' THEN attempts ELSE 0 END,
      last_key_suffix=p_key_suffix,updated_at=t WHERE usage_date=d;
  END LOOP;
  IF p_lane='status' THEN
    UPDATE public.youtube_status_frame SET last_frame=frame_id,cursor_video=next_cursor,
      reconcile_generation=CASE WHEN p_reconcile THEN ctl.generation ELSE NULL END WHERE id;
  END IF;
  receipt:=jsonb_build_object('legacy',false,'bucket',p_bucket,'keySuffix',p_key_suffix,
    'attempts',attempts,'serverNowMs',extract(epoch FROM t)*1000,
    'expiresAtMs',extract(epoch FROM frame_deadline)*1000,'day',billing_day,'chargedDays',to_jsonb(dates),
    'mode',ctl.mode,'generation',ctl.generation);
  IF p_lane='status' THEN receipt:=receipt||jsonb_build_object('frame',frame_id,'work',work,'overflow',overflow); END IF;
  RETURN receipt;
END $$;

CREATE OR REPLACE FUNCTION public.reserve_youtube_comments_feature(
  p_video text, p_key_suffix text, p_daily_limit integer
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public
SET lock_timeout='500ms'
SET statement_timeout='1500ms'
AS $fn$
DECLARE d date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date; used bigint;
BEGIN
  IF p_video IS NULL OR p_video !~ '^[A-Za-z0-9_-]{11}$'
    OR p_key_suffix IS NULL OR length(p_key_suffix)<>6
    OR p_daily_limit IS NULL OR p_daily_limit<=0 OR p_daily_limit>60000
    THEN RETURN 'unavailable'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
    WHERE s.platform='youtube' AND s.platform_video_id=p_video AND NOT s.is_hidden
      AND c.is_active AND c.review_status='approved')
    AND NOT EXISTS (
      -- Match visibleClip: visible video + approved clip channel. A source
      -- roster stream is not required; comments belong to the clip itself.
      SELECT 1 FROM public.clip_video cv JOIN public.clip_channel cc ON cc.id=cv.clip_channel_id
      WHERE cv.platform='youtube' AND cc.platform='youtube' AND cv.platform_video_id=p_video
        AND cv.status='visible' AND cc.review_status='approved'
    ) THEN RETURN 'unavailable'; END IF;
  INSERT INTO public.youtube_comments_budget VALUES(true,d,0) ON CONFLICT(id) DO NOTHING;
  -- Serialize all comment admissions, across videos, processes and API keys.
  PERFORM 1 FROM public.youtube_comments_budget WHERE id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.youtube_comments_budget
    WHERE id AND (usage_date>d OR (usage_date=d AND units_reserved>=300))) THEN RETURN 'limited'; END IF;
  -- Strict mode reserves comments inside atomic ordinary admission. Only legacy
  -- accounting retains the percentage cutoff and ledger-writer table lock.
  IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
    SELECT public.youtube_accounted_units(d) INTO used;
    IF used+1>=p_daily_limit*0.75 THEN RETURN 'limited'; END IF;
    LOCK TABLE public.youtube_quota_usage IN SHARE ROW EXCLUSIVE MODE;
    SELECT public.youtube_accounted_units(d) INTO used;
    IF used+1>=p_daily_limit*0.75 THEN RETURN 'limited'; END IF;
  END IF;
  UPDATE public.youtube_comments_budget b SET usage_date=d,
    units_reserved=CASE WHEN b.usage_date<d THEN 1 ELSE b.units_reserved+1 END
    WHERE id AND (b.usage_date<d OR (b.usage_date=d AND b.units_reserved<300));
  IF NOT FOUND THEN RETURN 'limited'; END IF;
  -- Charge once before HTTP. Lost/failed requests deliberately keep their debit.
  IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
  INSERT INTO public.youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
    VALUES(d,p_key_suffix,1,1) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET
      units_used=youtube_quota_usage.units_used+1,
      calls_count=youtube_quota_usage.calls_count+1,updated_at=clock_timestamp();
  END IF;
  RETURN 'ok';
END $fn$;
REVOKE ALL ON FUNCTION public.reserve_youtube_comments_feature(text,text,integer) FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.reserve_youtube_comments_v2(p_video text,p_key_suffix text,p_daily_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='400ms' SET statement_timeout='900ms' AS $$
DECLARE permit jsonb; state text;
BEGIN
  PERFORM public.lock_youtube_admission();
  IF (SELECT dispatch_paused FROM public.youtube_status_control WHERE youtube_status_control.id) THEN RETURN NULL; END IF;
  state:=public.reserve_youtube_comments_feature(p_video,p_key_suffix,p_daily_limit);
  IF state<>'ok' THEN RETURN jsonb_build_object('state',state); END IF;
  permit:=public.admit_youtube_request('ordinary',
    CASE WHEN (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id)
      THEN 'background' ELSE 'comments' END,p_key_suffix,p_daily_limit);
  IF permit IS NULL THEN RAISE EXCEPTION USING ERRCODE='YT001',MESSAGE='YouTube shared quota denied'; END IF;
  RETURN jsonb_build_object('state','ok','permit',permit);
EXCEPTION WHEN SQLSTATE 'YT001' THEN RETURN NULL; -- rollback feature reservation, never dispatch
END $$;
REVOKE ALL ON FUNCTION public.reserve_youtube_comments_v2(text,text,integer) FROM PUBLIC,anon,authenticated;

COMMIT;
