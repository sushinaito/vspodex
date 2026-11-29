-- Manual application required before compatible web/worker code. Default legacy
-- preserves lifecycle policy; strict accounting and observation require cutover.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='15s';

ALTER TABLE public.stream ADD COLUMN IF NOT EXISTS youtube_evidence smallint NOT NULL DEFAULT 0
  CHECK (youtube_evidence BETWEEN 0 AND 2);

CREATE TABLE IF NOT EXISTS public.youtube_status_control (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  mode text NOT NULL DEFAULT 'legacy' CHECK(mode IN ('legacy','fast','fallback','maintenance')),
  generation bigint NOT NULL DEFAULT 0,
  entered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatch_paused boolean NOT NULL DEFAULT false,
  dispatch_paused_at timestamptz,
  strict_since date,
  reconciled_generation bigint,
  reconciled_at timestamptz,
  CHECK(mode='legacy' OR strict_since IS NOT NULL)
);
INSERT INTO public.youtube_status_control(id) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.youtube_status_frame (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  last_frame bigint NOT NULL DEFAULT -1,
  cursor_video text NOT NULL DEFAULT '',
  reconcile_generation bigint
);
INSERT INTO public.youtube_status_frame(id) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.youtube_admission_day (
  usage_date date PRIMARY KEY,
  ordinary integer NOT NULL DEFAULT 0 CHECK(ordinary BETWEEN 0 AND 50980),
  status integer NOT NULL DEFAULT 0 CHECK(status BETWEEN 0 AND 6020),
  search integer NOT NULL DEFAULT 0 CHECK(search BETWEEN 0 AND 100),
  last_key_suffix text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.youtube_status_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_status_frame ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.youtube_admission_day ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.youtube_status_control,public.youtube_status_frame,public.youtube_admission_day
  FROM PUBLIC,anon,authenticated;

-- Date set is ordered for consistent lock acquisition. IMMUTABLE: caller passes
-- wall clock explicitly, so time-zone/day-boundary arithmetic is testable locally.
CREATE OR REPLACE FUNCTION public.youtube_charge_dates(p_at timestamptz)
RETURNS date[] LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER
SET search_path=pg_catalog,public AS $$
  WITH t AS (SELECT (p_at AT TIME ZONE 'America/Los_Angeles')::date AS d),
  b AS (SELECT d,d::timestamp AT TIME ZONE 'America/Los_Angeles' AS lo,
    (d+1)::timestamp AT TIME ZONE 'America/Los_Angeles' AS hi FROM t)
  SELECT CASE WHEN p_at<lo+interval '2 minutes' THEN ARRAY[d-1,d]
    WHEN p_at>=hi-interval '2 minutes' THEN ARRAY[d,d+1] ELSE ARRAY[d] END FROM b;
$$;

-- A single autocommit call: debit acknowledgement is the dispatch authority.
-- Callers MUST NOT run this through their ingestion transaction/savepoint.
-- Fixed advisory namespace 97001 serializes all owned quota writers by date.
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
    OR p_lane NOT IN ('background','status') OR p_key_suffix IS NULL OR length(p_key_suffix)<>6
    OR p_daily_limit IS NULL OR p_daily_limit<=0 OR p_daily_limit>60000
    OR (p_lane='status' AND p_bucket<>'ordinary') THEN RETURN NULL; END IF;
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
    IF ctl.mode<>'legacy' OR p_lane='status' THEN RETURN NULL; END IF;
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
        OR (p_lane='background' AND units.ordinary+attempts>background_ceiling)
        OR (p_lane='status' AND units.status+attempts>6020))) THEN RETURN NULL; END IF;
  END LOOP;
  -- Recheck after candidate/row work, before debiting. Never authorize an old
  -- frame with a new ten-second allowance after waiting for a database slot.
  t:=clock_timestamp();
  IF public.youtube_charge_dates(t) IS DISTINCT FROM dates OR t>=frame_deadline THEN RETURN NULL; END IF;
  FOREACH d IN ARRAY dates LOOP
    UPDATE public.youtube_admission_day SET
      ordinary=ordinary+CASE WHEN p_bucket='ordinary' AND p_lane='background' THEN attempts ELSE 0 END,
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

CREATE OR REPLACE FUNCTION public.youtube_accounted_units(p_day date)
RETURNS bigint LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
  SELECT CASE WHEN c.strict_since IS NOT NULL AND p_day>=c.strict_since
    THEN coalesce((SELECT ordinary+status FROM public.youtube_admission_day WHERE usage_date=p_day),0)
    ELSE coalesce((SELECT sum(units_used) FROM public.youtube_quota_usage WHERE usage_date=p_day),0) END
  FROM public.youtube_status_control c WHERE id;
$$;
REVOKE ALL ON FUNCTION public.youtube_charge_dates(timestamptz),
  public.admit_youtube_request(text,text,text,integer,bigint,boolean),
  public.youtube_accounted_units(date) FROM PUBLIC,anon,authenticated;

-- Wire projections remove keys and caller-known fields. The full internal
-- receipt remains useful to SQL feature wrappers, with no extra network trip.
CREATE OR REPLACE FUNCTION public.youtube_dispatch_receipt(p jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path=pg_catalog,public AS $$
  SELECT jsonb_build_array(p->'legacy',p->'serverNowMs',p->'expiresAtMs',p->'day',p->'chargedDays');
$$;
CREATE OR REPLACE FUNCTION public.youtube_status_receipt(p jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path=pg_catalog,public AS $$
  WITH owners AS (SELECT ARRAY(SELECT DISTINCT value->>1 FROM jsonb_array_elements(p->'work') ORDER BY 1) AS ids)
  SELECT jsonb_build_array(p->'mode',p->'generation',p->'frame',p->'overflow',p->'enteredAt',p->'paused',
    CASE WHEN p ? 'attempts' AND (p->>'attempts')::int>0 THEN public.youtube_dispatch_receipt(p) ELSE NULL END,
    to_jsonb(owners.ids),coalesce((SELECT jsonb_agg(jsonb_build_array(value->>0,array_position(owners.ids,value->>1)-1,value->2) ORDER BY ord)
      FROM jsonb_array_elements(p->'work') WITH ORDINALITY e(value,ord)),'[]'::jsonb)) FROM owners;
$$;
REVOKE ALL ON FUNCTION public.youtube_dispatch_receipt(jsonb),public.youtube_status_receipt(jsonb) FROM PUBLIC,anon,authenticated;

-- Shared mode barrier and stable identity locks include absent rows. Full writers
-- call this inside their short ingestion transaction, before stream mutations.
CREATE OR REPLACE FUNCTION public.youtube_snapshot_state(p_items jsonb,p_channel uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE active boolean; item jsonb; result jsonb;
BEGIN
  IF jsonb_typeof(p_items)<>'array' OR jsonb_array_length(p_items)>10000 THEN
    RAISE EXCEPTION 'invalid YouTube snapshot';
  END IF;
  SELECT mode<>'legacy' INTO STRICT active FROM public.youtube_status_control WHERE youtube_status_control.id FOR SHARE;
  -- Channel metadata writes below use the same channel-before-stream order.
  PERFORM 1 FROM public.channel WHERE id=p_channel FOR UPDATE;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) ORDER BY value->>0 LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('youtube-stream:'||(item->>0),97002));
  END LOOP;
  -- Lock only the identities in this bounded input, then compare in SQL.
  PERFORM s.id FROM public.stream s WHERE s.platform='youtube'
    AND s.platform_video_id IN (SELECT value->>0 FROM jsonb_array_elements(p_items))
    ORDER BY s.platform_video_id FOR UPDATE;
  -- The caller already owns the input identity: return its ordinal rather
  -- than repeating video IDs/status strings/default hide flags on every poll.
  WITH compared AS (
    SELECT s.id,s.platform_video_id,i.ord-1 AS input_index,
      CASE s.status WHEN 'scheduled' THEN 0 WHEN 'live' THEN 1 ELSE 2 END AS state,
      s.youtube_evidence+CASE WHEN s.is_hidden THEN 4 ELSE 0 END AS flags,s.hidden_reason,
      (s.title IS DISTINCT FROM i.value->>1
        OR date_trunc('milliseconds',s.scheduled_start_at) IS DISTINCT FROM (i.value->>2)::timestamptz
        OR (i.value->>3 IS NOT NULL AND s.game_name_raw IS DISTINCT FROM i.value->>3)) AS visible_diff,
      CASE WHEN active AND ((i.value->>4)::int=0 OR s.youtube_evidence>(i.value->>4)::int
        OR (s.youtube_evidence=(i.value->>4)::int AND (
          date_trunc('milliseconds',s.actual_start_at) IS DISTINCT FROM (i.value->>5)::timestamptz
          OR date_trunc('milliseconds',s.actual_end_at) IS DISTINCT FROM (i.value->>6)::timestamptz)))
        THEN jsonb_build_array(s.actual_start_at,s.actual_end_at,s.has_archive) END AS retained
    FROM public.stream s JOIN jsonb_array_elements(p_items) WITH ORDINALITY i(value,ord)
      ON s.platform_video_id=i.value->>0 WHERE s.platform='youtube'
  ) SELECT coalesce(jsonb_agg(jsonb_build_array(id,input_index,state,flags,visible_diff)
      || CASE WHEN hidden_reason IS NOT NULL OR retained IS NOT NULL THEN jsonb_build_array(hidden_reason) ELSE '[]'::jsonb END
      || CASE WHEN retained IS NOT NULL THEN jsonb_build_array(retained) ELSE '[]'::jsonb END
    ORDER BY platform_video_id),'[]'::jsonb) INTO result FROM compared;
  RETURN jsonb_build_object('active',active,'rows',result);
END $$;
REVOKE ALL ON FUNCTION public.youtube_snapshot_state(jsonb,uuid) FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.apply_youtube_status(p_generation bigint,p_items jsonb,p_frame bigint)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='500ms' SET statement_timeout='2800ms' AS $$
DECLARE ctl public.youtube_status_control; item jsonb; previous public.stream;
  started timestamptz; ended timestamptz; evidence integer; next_status public.stream_status;
  unhide boolean; changes integer:=0; t timestamptz:=clock_timestamp();
BEGIN
  IF jsonb_typeof(p_items)<>'array' OR jsonb_array_length(p_items)>100 THEN RAISE EXCEPTION 'invalid status batch'; END IF;
  SELECT * INTO STRICT ctl FROM public.youtube_status_control WHERE youtube_status_control.id FOR SHARE;
  IF ctl.mode='legacy' OR ctl.dispatch_paused OR ctl.generation<>p_generation THEN RETURN 0; END IF;
  IF p_frame IS NULL OR t<to_timestamp(p_frame*30) OR t>=to_timestamp(p_frame*30)+interval '10 seconds' THEN
    RAISE EXCEPTION USING ERRCODE='57014',MESSAGE='expired YouTube status frame';
  END IF;
  -- Approval stays stable through commit; do not lock the polling link, which
  -- legacy full polling can hold across HTTP. Recheck its owner below.
  PERFORM c.id FROM public.channel c WHERE c.id IN (
    SELECT s.channel_id FROM public.stream s JOIN jsonb_array_elements(p_items) i(value)
      ON s.platform_video_id=i.value->>'video' WHERE s.platform='youtube'
  ) ORDER BY c.id FOR SHARE;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) ORDER BY value->>'video' LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('youtube-stream:'||(item->>'video'),97002));
  END LOOP;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) ORDER BY value->>'video' LOOP
    started:=(item->>'start')::timestamptz; ended:=(item->>'end')::timestamptz;
    IF started IS NULL OR NOT isfinite(started) OR (ended IS NOT NULL AND (NOT isfinite(ended) OR ended<started)) THEN CONTINUE; END IF;
    evidence:=CASE WHEN ended IS NULL THEN 1 ELSE 2 END;
    SELECT s.* INTO previous FROM public.stream s
      JOIN public.channel c ON c.id=s.channel_id
      JOIN public.channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
      WHERE s.platform='youtube' AND s.platform_video_id=item->>'video'
        AND l.platform_channel_id=item->>'channel' AND c.is_active AND c.review_status='approved'
      FOR UPDATE OF s;
    IF NOT FOUND OR previous.youtube_evidence>=evidence THEN CONTINUE; END IF;
    unhide:=previous.is_hidden AND coalesce(previous.hidden_reason='youtube_no_show',false)
      AND (evidence=1 OR coalesce((item->>'archive')::boolean,false));
    IF previous.is_hidden AND NOT unhide THEN CONTINUE; END IF;
    next_status:=CASE WHEN evidence=1 THEN 'live'::public.stream_status ELSE 'ended'::public.stream_status END;
    UPDATE public.stream SET status=next_status,actual_start_at=started,actual_end_at=ended,
      youtube_evidence=evidence,has_archive=has_archive OR (evidence=2 AND coalesce((item->>'archive')::boolean,false)),
      is_hidden=CASE WHEN unhide THEN false ELSE is_hidden END,
      hidden_reason=CASE WHEN unhide THEN NULL ELSE hidden_reason END,updated_at=t WHERE id=previous.id;
    IF previous.status<>next_status THEN
      INSERT INTO public.stream_status_history(stream_id,from_status,to_status) VALUES(previous.id,previous.status,next_status);
      IF next_status='live' AND started<=t AND started>=t-interval '30 minutes' THEN
        INSERT INTO public.notification_outbox(stream_id,kind) VALUES(previous.id,'live') ON CONFLICT DO NOTHING;
      END IF;
    END IF;
    IF previous.status<>next_status OR unhide THEN changes:=changes+1; END IF;
  END LOOP;
  IF clock_timestamp()>=to_timestamp(p_frame*30)+interval '10 seconds' THEN
    RAISE EXCEPTION USING ERRCODE='57014',MESSAGE='expired YouTube status commit';
  END IF;
  RETURN changes;
END $$;
REVOKE ALL ON FUNCTION public.apply_youtube_status(bigint,jsonb,bigint) FROM PUBLIC,anon,authenticated;


CREATE OR REPLACE FUNCTION public.youtube_legacy_dispatch_allowed()
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE allowed boolean;
BEGIN
  SELECT strict_since IS NULL AND NOT dispatch_paused INTO allowed
    FROM public.youtube_status_control WHERE youtube_status_control.id FOR SHARE;
  RETURN coalesce(allowed,false);
END $$;
REVOKE ALL ON FUNCTION public.youtube_legacy_dispatch_allowed() FROM PUBLIC,anon,authenticated;
-- Prepaid feature wrappers acquire the same date/mode locks before any feature
-- or stream locks. Re-entering admission after eligibility does not reverse
-- lock order; a clock/window change aborts the whole claim before HTTP.
CREATE OR REPLACE FUNCTION public.lock_youtube_admission()
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE dates date[]:=public.youtube_charge_dates(clock_timestamp()); d date;
BEGIN
  FOREACH d IN ARRAY dates LOOP
    PERFORM pg_advisory_xact_lock(97001,(d-date '2000-01-01')::integer);
  END LOOP;
  PERFORM 1 FROM public.youtube_status_control WHERE youtube_status_control.id FOR SHARE;
  IF public.youtube_charge_dates(clock_timestamp()) IS DISTINCT FROM dates THEN
    RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='youtube prepaid date changed while locking';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.lock_youtube_admission() FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.claim_watch_youtube_status(
  p_host uuid, p_key_suffix text, p_daily_limit integer
) RETURNS TABLE (id uuid, video_id text, channel_id text, checked_at text)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '500ms'
SET statement_timeout = '1500ms'
AS $$
DECLARE
  v_ids uuid[];
  v_day date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
  v_used bigint;
BEGIN
  IF NOT public.youtube_legacy_dispatch_allowed() THEN RETURN; END IF;
  IF p_key_suffix IS NULL OR length(p_key_suffix) <> 6
    OR p_daily_limit IS NULL OR p_daily_limit <= 0 OR p_daily_limit > 60000 THEN
    RETURN;
  END IF;

  -- Row locks prevent duplicate HTTP across simultaneous host/viewer requests.
  SELECT array_agg(d.id) INTO v_ids FROM (
    SELECT es.id FROM external_stream es
    JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.platform='youtube' AND es.status='scheduled' AND es.expires_at>clock_timestamp()
      AND es.platform_video_id ~ '^[A-Za-z0-9_-]{11}$'
      AND x.review_status='approved'
      AND COALESCE(CASE WHEN x.platform='youtube' THEN x.platform_channel_id
        WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END,'') ~ '^UC[A-Za-z0-9_-]{22}$'
      AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=clock_timestamp()-interval '2 minutes')
      AND EXISTS (
        SELECT 1 FROM stream_collaborator sc
        JOIN stream s ON s.id=sc.stream_id
        JOIN channel c ON c.id=s.channel_id
        WHERE s.id=p_host AND sc.external_streamer_id=x.id
          -- External chips inherit account approval, not the per-mention status.
          AND s.status='live' AND NOT s.is_hidden
          AND c.is_active AND c.review_status='approved'
      )
      AND NOT EXISTS (SELECT 1 FROM stream dup
        WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
    ORDER BY es.watch_status_checked_at ASC NULLS FIRST, es.id
    LIMIT 24 FOR UPDATE OF es SKIP LOCKED
  ) d;
  IF v_ids IS NULL THEN RETURN; END IF;

  -- Denied/failed attempts also cool down; request floods cannot spin on SQL.
  UPDATE external_stream es SET watch_status_checked_at=clock_timestamp() WHERE es.id=ANY(v_ids);
  INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)
    VALUES(true,v_day,0) ON CONFLICT ON CONSTRAINT watch_youtube_status_budget_pkey DO NOTHING;
  PERFORM 1 FROM watch_youtube_status_budget b WHERE b.id FOR UPDATE;
  SELECT COALESCE(sum(q.units_used),0) INTO v_used
    FROM youtube_quota_usage q WHERE q.usage_date=v_day;
  IF v_used+1 > p_daily_limit * 0.90 THEN RETURN; END IF;
  BEGIN
  UPDATE watch_youtube_status_budget b
    SET usage_date=v_day,
      units_reserved=CASE WHEN b.usage_date<v_day THEN 1 ELSE b.units_reserved+1 END,
      updated_at=clock_timestamp()
    WHERE b.id AND (b.usage_date<v_day OR (b.usage_date=v_day AND b.units_reserved<1500));
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT reserve_external_refresh('youtube',1,false) THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='refresh budget denied';
  END IF;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN; END;
  INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
    VALUES(v_day,p_key_suffix,1,1)
    ON CONFLICT (usage_date,api_key_suffix) DO UPDATE SET
      units_used=youtube_quota_usage.units_used+1,
      calls_count=youtube_quota_usage.calls_count+1, updated_at=clock_timestamp();

  RETURN QUERY SELECT es.id,es.platform_video_id,
    CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END,
    es.watch_status_checked_at::text
    FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.id=ANY(v_ids);
END;
$$;
CREATE OR REPLACE FUNCTION public.claim_watch_youtube_status_feature(
  p_host uuid, p_key_suffix text, p_daily_limit integer
) RETURNS TABLE (id uuid, video_id text, channel_id text, checked_at text)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '500ms'
SET statement_timeout = '1500ms'
AS $$
DECLARE
  v_ids uuid[];
  v_day date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
  v_used bigint;
BEGIN
  IF p_key_suffix IS NULL OR length(p_key_suffix) <> 6
    OR p_daily_limit IS NULL OR p_daily_limit <= 0 OR p_daily_limit > 60000 THEN
    RETURN;
  END IF;

  -- Row locks prevent duplicate HTTP across simultaneous host/viewer requests.

  INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)
    VALUES(true,v_day,0) ON CONFLICT ON CONSTRAINT watch_youtube_status_budget_pkey DO NOTHING;
  PERFORM 1 FROM watch_youtube_status_budget b WHERE b.id FOR UPDATE;
  INSERT INTO external_refresh_viewer_budget(platform,usage_date,units_reserved)
    VALUES('youtube',v_day,0) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM external_refresh_viewer_budget WHERE platform='youtube' FOR UPDATE;
  PERFORM 1 FROM youtube_live_refresh_budget b WHERE b.id FOR UPDATE;
  SELECT array_agg(d.id) INTO v_ids FROM (
    SELECT es.id FROM external_stream es
    JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.platform='youtube' AND es.status='scheduled' AND es.expires_at>clock_timestamp()
      AND es.platform_video_id ~ '^[A-Za-z0-9_-]{11}$'
      AND x.review_status='approved'
      AND COALESCE(CASE WHEN x.platform='youtube' THEN x.platform_channel_id
        WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END,'') ~ '^UC[A-Za-z0-9_-]{22}$'
      AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=clock_timestamp()-interval '2 minutes')
      AND EXISTS (
        SELECT 1 FROM stream_collaborator sc
        JOIN stream s ON s.id=sc.stream_id
        JOIN channel c ON c.id=s.channel_id
        WHERE s.id=p_host AND sc.external_streamer_id=x.id
          -- External chips inherit account approval, not the per-mention status.
          AND s.status='live' AND NOT s.is_hidden
          AND c.is_active AND c.review_status='approved'
      )
      AND NOT EXISTS (SELECT 1 FROM stream dup
        WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
    ORDER BY es.watch_status_checked_at ASC NULLS FIRST, es.id
    LIMIT 24 FOR UPDATE OF es SKIP LOCKED
  ) d;
  IF v_ids IS NULL THEN RETURN; END IF;

  -- Denied/failed attempts also cool down; request floods cannot spin on SQL.
  UPDATE external_stream es SET watch_status_checked_at=clock_timestamp() WHERE es.id=ANY(v_ids);
  INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)
    VALUES(true,v_day,0) ON CONFLICT ON CONSTRAINT watch_youtube_status_budget_pkey DO NOTHING;
  PERFORM 1 FROM watch_youtube_status_budget b WHERE b.id FOR UPDATE;
  SELECT public.youtube_accounted_units(v_day) INTO v_used;
  IF v_used+1 > p_daily_limit * 0.90 THEN RETURN; END IF;
  BEGIN
  UPDATE watch_youtube_status_budget b
    SET usage_date=v_day,
      units_reserved=CASE WHEN b.usage_date<v_day THEN 1 ELSE b.units_reserved+1 END,
      updated_at=clock_timestamp()
    WHERE b.id AND (b.usage_date<v_day OR (b.usage_date=v_day AND b.units_reserved<1500));
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT reserve_external_refresh('youtube',1,false) THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='refresh budget denied';
  END IF;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN; END;
  IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
  INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
    VALUES(v_day,p_key_suffix,1,1)
    ON CONFLICT (usage_date,api_key_suffix) DO UPDATE SET
      units_used=youtube_quota_usage.units_used+1,
      calls_count=youtube_quota_usage.calls_count+1, updated_at=clock_timestamp();
  END IF;

  RETURN QUERY SELECT es.id,es.platform_video_id,
    CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END,
    es.watch_status_checked_at::text
    FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.id=ANY(v_ids);
END;
$$;
REVOKE ALL ON FUNCTION public.claim_watch_youtube_status_feature(uuid,text,integer) FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.claim_watch_youtube_status_v2(p_host uuid,p_key_suffix text,p_daily_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='400ms' SET statement_timeout='900ms' AS $$
DECLARE permit jsonb; work jsonb;
BEGIN
  PERFORM public.lock_youtube_admission();
  IF (SELECT dispatch_paused FROM public.youtube_status_control WHERE youtube_status_control.id) THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(v)),'[]'::jsonb) INTO work FROM public.claim_watch_youtube_status_feature(p_host,p_key_suffix,p_daily_limit) v;
  IF jsonb_array_length(work)=0 THEN RETURN NULL; END IF;
  permit:=public.admit_youtube_request('ordinary','background',p_key_suffix,p_daily_limit);
  IF permit IS NULL THEN RAISE EXCEPTION USING ERRCODE='YT001',MESSAGE='YouTube shared quota denied'; END IF;
  RETURN jsonb_build_object('permit',permit,'work',work);
EXCEPTION WHEN SQLSTATE 'YT001' THEN RETURN NULL; -- rollback feature reservation, never dispatch
END $$;
REVOKE ALL ON FUNCTION public.claim_watch_youtube_status_v2(uuid,text,integer) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.claim_watch_youtube_video_status(
  p_video_id text, p_key_suffix text, p_daily_limit integer
) RETURNS TABLE (id uuid, video_id text, channel_id text, checked_at text)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '500ms'
SET statement_timeout = '1500ms'
AS $$
DECLARE
  v_ids uuid[];
  v_day date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
  v_used bigint;
BEGIN
  IF NOT public.youtube_legacy_dispatch_allowed() THEN RETURN; END IF;
  IF p_video_id IS NULL OR p_video_id !~ '^[A-Za-z0-9_-]{11}$'
    OR p_key_suffix IS NULL OR length(p_key_suffix) <> 6
    OR p_daily_limit IS NULL OR p_daily_limit <= 0 OR p_daily_limit > 60000 THEN
    RETURN;
  END IF;

  SELECT array_agg(d.id) INTO v_ids FROM (
    SELECT es.id FROM external_stream es
    JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.platform='youtube' AND es.platform_video_id=p_video_id
      AND es.status IN ('scheduled','live') AND es.expires_at>clock_timestamp()
      AND x.review_status='approved'
      AND COALESCE(CASE WHEN x.platform='youtube' THEN x.platform_channel_id
        WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END,'') ~ '^UC[A-Za-z0-9_-]{22}$'
      AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=clock_timestamp()-interval '20 minutes')
      AND NOT EXISTS (SELECT 1 FROM stream dup
        WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
    ORDER BY es.id
    LIMIT 1 FOR UPDATE OF es SKIP LOCKED
  ) d;
  IF v_ids IS NULL THEN RETURN; END IF;

  UPDATE external_stream es SET watch_status_checked_at=clock_timestamp() WHERE es.id=ANY(v_ids);
  INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)
    VALUES(true,v_day,0) ON CONFLICT ON CONSTRAINT watch_youtube_status_budget_pkey DO NOTHING;
  PERFORM 1 FROM watch_youtube_status_budget b WHERE b.id FOR UPDATE;
  SELECT COALESCE(sum(q.units_used),0) INTO v_used
    FROM youtube_quota_usage q WHERE q.usage_date=v_day;
  IF v_used+1 > p_daily_limit * 0.90 THEN RETURN; END IF;
  BEGIN
  UPDATE watch_youtube_status_budget b
    SET usage_date=v_day,
      units_reserved=CASE WHEN b.usage_date<v_day THEN 1 ELSE b.units_reserved+1 END,
      updated_at=clock_timestamp()
    WHERE b.id AND (b.usage_date<v_day OR (b.usage_date=v_day AND b.units_reserved<1500));
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT reserve_external_refresh('youtube',1,NOT EXISTS(SELECT 1 FROM stream_collaborator sc JOIN stream h ON h.id=sc.stream_id JOIN channel c ON c.id=h.channel_id JOIN external_stream b ON b.external_streamer_id=sc.external_streamer_id WHERE b.id=ANY(v_ids) AND sc.review_status<>'rejected' AND h.status='live' AND NOT h.is_hidden AND c.is_active AND c.review_status='approved')) THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='refresh budget denied';
  END IF;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN; END;
  INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
    VALUES(v_day,p_key_suffix,1,1)
    ON CONFLICT (usage_date,api_key_suffix) DO UPDATE SET
      units_used=youtube_quota_usage.units_used+1,
      calls_count=youtube_quota_usage.calls_count+1, updated_at=clock_timestamp();

  RETURN QUERY SELECT es.id,es.platform_video_id,
    CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END,
    es.watch_status_checked_at::text
    FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.id=ANY(v_ids);
END;
$$;
CREATE OR REPLACE FUNCTION public.claim_watch_youtube_video_status_feature(
  p_video_id text, p_key_suffix text, p_daily_limit integer
) RETURNS TABLE (id uuid, video_id text, channel_id text, checked_at text)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '500ms'
SET statement_timeout = '1500ms'
AS $$
DECLARE
  v_ids uuid[];
  v_day date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
  v_used bigint;
BEGIN
  IF p_video_id IS NULL OR p_video_id !~ '^[A-Za-z0-9_-]{11}$'
    OR p_key_suffix IS NULL OR length(p_key_suffix) <> 6
    OR p_daily_limit IS NULL OR p_daily_limit <= 0 OR p_daily_limit > 60000 THEN
    RETURN;
  END IF;


  INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)
    VALUES(true,v_day,0) ON CONFLICT ON CONSTRAINT watch_youtube_status_budget_pkey DO NOTHING;
  PERFORM 1 FROM watch_youtube_status_budget b WHERE b.id FOR UPDATE;
  INSERT INTO external_refresh_viewer_budget(platform,usage_date,units_reserved)
    VALUES('youtube',v_day,0) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM external_refresh_viewer_budget WHERE platform='youtube' FOR UPDATE;
  PERFORM 1 FROM youtube_live_refresh_budget b WHERE b.id FOR UPDATE;
  SELECT array_agg(d.id) INTO v_ids FROM (
    SELECT es.id FROM external_stream es
    JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.platform='youtube' AND es.platform_video_id=p_video_id
      AND es.status IN ('scheduled','live') AND es.expires_at>clock_timestamp()
      AND x.review_status='approved'
      AND COALESCE(CASE WHEN x.platform='youtube' THEN x.platform_channel_id
        WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END,'') ~ '^UC[A-Za-z0-9_-]{22}$'
      AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=clock_timestamp()-interval '20 minutes')
      AND NOT EXISTS (SELECT 1 FROM stream dup
        WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
    ORDER BY es.id
    LIMIT 1 FOR UPDATE OF es SKIP LOCKED
  ) d;
  IF v_ids IS NULL THEN RETURN; END IF;

  UPDATE external_stream es SET watch_status_checked_at=clock_timestamp() WHERE es.id=ANY(v_ids);
  INSERT INTO watch_youtube_status_budget(id,usage_date,units_reserved)
    VALUES(true,v_day,0) ON CONFLICT ON CONSTRAINT watch_youtube_status_budget_pkey DO NOTHING;
  PERFORM 1 FROM watch_youtube_status_budget b WHERE b.id FOR UPDATE;
  SELECT public.youtube_accounted_units(v_day) INTO v_used;
  IF v_used+1 > p_daily_limit * 0.90 THEN RETURN; END IF;
  BEGIN
  UPDATE watch_youtube_status_budget b
    SET usage_date=v_day,
      units_reserved=CASE WHEN b.usage_date<v_day THEN 1 ELSE b.units_reserved+1 END,
      updated_at=clock_timestamp()
    WHERE b.id AND (b.usage_date<v_day OR (b.usage_date=v_day AND b.units_reserved<1500));
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT reserve_external_refresh('youtube',1,NOT EXISTS(SELECT 1 FROM stream_collaborator sc JOIN stream h ON h.id=sc.stream_id JOIN channel c ON c.id=h.channel_id JOIN external_stream b ON b.external_streamer_id=sc.external_streamer_id WHERE b.id=ANY(v_ids) AND sc.review_status<>'rejected' AND h.status='live' AND NOT h.is_hidden AND c.is_active AND c.review_status='approved')) THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='refresh budget denied';
  END IF;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN; END;
  IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
  INSERT INTO youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
    VALUES(v_day,p_key_suffix,1,1)
    ON CONFLICT (usage_date,api_key_suffix) DO UPDATE SET
      units_used=youtube_quota_usage.units_used+1,
      calls_count=youtube_quota_usage.calls_count+1, updated_at=clock_timestamp();
  END IF;

  RETURN QUERY SELECT es.id,es.platform_video_id,
    CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END,
    es.watch_status_checked_at::text
    FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.id=ANY(v_ids);
END;
$$;
REVOKE ALL ON FUNCTION public.claim_watch_youtube_video_status_feature(text,text,integer) FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.claim_watch_youtube_video_status_v2(p_video_id text,p_key_suffix text,p_daily_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='400ms' SET statement_timeout='900ms' AS $$
DECLARE permit jsonb; work jsonb;
BEGIN
  PERFORM public.lock_youtube_admission();
  IF (SELECT dispatch_paused FROM public.youtube_status_control WHERE youtube_status_control.id) THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_agg(to_jsonb(v)),'[]'::jsonb) INTO work FROM public.claim_watch_youtube_video_status_feature(p_video_id,p_key_suffix,p_daily_limit) v;
  IF jsonb_array_length(work)=0 THEN RETURN NULL; END IF;
  permit:=public.admit_youtube_request('ordinary','background',p_key_suffix,p_daily_limit);
  IF permit IS NULL THEN RAISE EXCEPTION USING ERRCODE='YT001',MESSAGE='YouTube shared quota denied'; END IF;
  RETURN jsonb_build_object('permit',permit,'work',work);
EXCEPTION WHEN SQLSTATE 'YT001' THEN RETURN NULL; -- rollback feature reservation, never dispatch
END $$;
REVOKE ALL ON FUNCTION public.claim_watch_youtube_video_status_v2(text,text,integer) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.reserve_youtube_comments(
  p_video text, p_key_suffix text, p_daily_limit integer
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public
SET lock_timeout='500ms'
SET statement_timeout='1500ms'
AS $fn$
DECLARE d date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date; used bigint;
BEGIN
  IF NOT public.youtube_legacy_dispatch_allowed() THEN RETURN 'unavailable'; END IF;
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
  SELECT COALESCE(sum(units_used),0) INTO used FROM public.youtube_quota_usage WHERE usage_date=d;
  IF used+1>=p_daily_limit*0.75 THEN RETURN 'limited'; END IF;
  -- Other consumers do not lock the comments singleton. Serialize this final
  -- check with every ledger INSERT/UPDATE, including a previously unseen key.
  -- No provider HTTP occurs while this short transaction holds the lock.
  LOCK TABLE public.youtube_quota_usage IN SHARE ROW EXCLUSIVE MODE;
  SELECT COALESCE(sum(units_used),0) INTO used FROM public.youtube_quota_usage WHERE usage_date=d;
  IF used+1>=p_daily_limit*0.75 THEN RETURN 'limited'; END IF;
  UPDATE public.youtube_comments_budget b SET usage_date=d,
    units_reserved=CASE WHEN b.usage_date<d THEN 1 ELSE b.units_reserved+1 END
    WHERE id AND (b.usage_date<d OR (b.usage_date=d AND b.units_reserved<300));
  IF NOT FOUND THEN RETURN 'limited'; END IF;
  -- Charge once before HTTP. Lost/failed requests deliberately keep their debit.
  INSERT INTO public.youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
    VALUES(d,p_key_suffix,1,1) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET
      units_used=youtube_quota_usage.units_used+1,
      calls_count=youtube_quota_usage.calls_count+1,updated_at=clock_timestamp();
  RETURN 'ok';
END $fn$;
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
  SELECT public.youtube_accounted_units(d) INTO used;
  IF used+1>=p_daily_limit*0.75 THEN RETURN 'limited'; END IF;
  -- Other consumers do not lock the comments singleton. Serialize this final
  -- check with every ledger INSERT/UPDATE, including a previously unseen key.
  -- No provider HTTP occurs while this short transaction holds the lock.
  IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
    LOCK TABLE public.youtube_quota_usage IN SHARE ROW EXCLUSIVE MODE;
  END IF;
  SELECT public.youtube_accounted_units(d) INTO used;
  IF used+1>=p_daily_limit*0.75 THEN RETURN 'limited'; END IF;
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
  permit:=public.admit_youtube_request('ordinary','background',p_key_suffix,p_daily_limit);
  IF permit IS NULL THEN RAISE EXCEPTION USING ERRCODE='YT001',MESSAGE='YouTube shared quota denied'; END IF;
  RETURN jsonb_build_object('state','ok','permit',permit);
EXCEPTION WHEN SQLSTATE 'YT001' THEN RETURN NULL; -- rollback feature reservation, never dispatch
END $$;
REVOKE ALL ON FUNCTION public.reserve_youtube_comments_v2(text,text,integer) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.reserve_reverse_collaborator(p_kind text,p_key text,p_limit integer)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='500ms' SET statement_timeout='3s'
AS $$
DECLARE d date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
  b public.reverse_collaborator_budget; used bigint;
BEGIN
  IF p_kind<>'lookup' THEN
    IF NOT public.youtube_legacy_dispatch_allowed() THEN RETURN false; END IF;
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('lookup','search','ordinary') OR p_limit IS NULL
    OR p_limit<=0 OR p_limit>60000 THEN RETURN false; END IF;
  IF p_kind<>'lookup' AND (p_key IS NULL OR length(p_key)<>6) THEN RETURN false; END IF;
  SELECT * INTO b FROM public.reverse_collaborator_budget WHERE id FOR UPDATE;
  IF NOT FOUND OR b.usage_date>d THEN RETURN false; END IF;
  IF b.usage_date<d THEN b.lookups:=0; b.searches:=0; b.ordinary:=0; END IF;
  IF (p_kind='lookup' AND b.lookups>=20) OR (p_kind='search' AND b.searches>=20)
    OR (p_kind='ordinary' AND b.ordinary>=60) THEN RETURN false; END IF;
  IF p_kind<>'lookup' THEN
    -- Only the daemon backend can reach this branch: the reviewer receives no
    -- quota-ledger grants. Shared ordinary usage must be known and below 75%.
    SELECT sum(units_used) INTO used FROM public.youtube_quota_usage WHERE usage_date=d;
    IF used IS NULL OR used+1>=p_limit*0.75 THEN RETURN false; END IF;
    IF p_kind='ordinary' THEN
      LOCK TABLE public.youtube_quota_usage IN SHARE ROW EXCLUSIVE MODE;
      SELECT sum(units_used) INTO used FROM public.youtube_quota_usage WHERE usage_date=d;
      IF used IS NULL OR used+1>=p_limit*0.75 THEN RETURN false; END IF;
      INSERT INTO public.youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
        VALUES(d,p_key,1,1) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET
          units_used=youtube_quota_usage.units_used+1,calls_count=youtube_quota_usage.calls_count+1,updated_at=clock_timestamp();
    END IF;
  END IF;
  UPDATE public.reverse_collaborator_budget SET usage_date=d,
    lookups=b.lookups+CASE WHEN p_kind='lookup' THEN 1 ELSE 0 END,
    searches=b.searches+CASE WHEN p_kind='search' THEN 1 ELSE 0 END,
    ordinary=b.ordinary+CASE WHEN p_kind='ordinary' THEN 1 ELSE 0 END WHERE id;
  RETURN true;
END $$;
CREATE OR REPLACE FUNCTION public.reserve_reverse_collaborator_feature(p_kind text,p_key text,p_limit integer)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='500ms' SET statement_timeout='3s'
AS $$
DECLARE d date := (clock_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
  b public.reverse_collaborator_budget; used bigint;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('lookup','search','ordinary') OR p_limit IS NULL
    OR p_limit<=0 OR p_limit>60000 THEN RETURN false; END IF;
  IF p_kind<>'lookup' AND (p_key IS NULL OR length(p_key)<>6) THEN RETURN false; END IF;
  SELECT * INTO b FROM public.reverse_collaborator_budget WHERE id FOR UPDATE;
  IF NOT FOUND OR b.usage_date>d THEN RETURN false; END IF;
  IF b.usage_date<d THEN b.lookups:=0; b.searches:=0; b.ordinary:=0; END IF;
  IF (p_kind='lookup' AND b.lookups>=20) OR (p_kind='search' AND b.searches>=20)
    OR (p_kind='ordinary' AND b.ordinary>=60) THEN RETURN false; END IF;
  IF p_kind<>'lookup' THEN
    -- Only the daemon backend can reach this branch: the reviewer receives no
    -- quota-ledger grants. Shared ordinary usage must be known and below 75%.
    SELECT public.youtube_accounted_units(d) INTO used;
    IF used IS NULL OR used+1>=p_limit*0.75 THEN RETURN false; END IF;
    IF p_kind='ordinary' THEN
      IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
    LOCK TABLE public.youtube_quota_usage IN SHARE ROW EXCLUSIVE MODE;
  END IF;
      SELECT public.youtube_accounted_units(d) INTO used;
      IF used IS NULL OR used+1>=p_limit*0.75 THEN RETURN false; END IF;
      IF (SELECT strict_since IS NULL FROM public.youtube_status_control WHERE youtube_status_control.id) THEN
  INSERT INTO public.youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count)
        VALUES(d,p_key,1,1) ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET
          units_used=youtube_quota_usage.units_used+1,calls_count=youtube_quota_usage.calls_count+1,updated_at=clock_timestamp();
  END IF;
    END IF;
  END IF;
  UPDATE public.reverse_collaborator_budget SET usage_date=d,
    lookups=b.lookups+CASE WHEN p_kind='lookup' THEN 1 ELSE 0 END,
    searches=b.searches+CASE WHEN p_kind='search' THEN 1 ELSE 0 END,
    ordinary=b.ordinary+CASE WHEN p_kind='ordinary' THEN 1 ELSE 0 END WHERE id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.reserve_reverse_collaborator_feature(text,text,integer) FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.reserve_reverse_collaborator_v2(p_kind text,p_key text,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='400ms' SET statement_timeout='900ms' AS $$
DECLARE permit jsonb; allowed boolean;
BEGIN
  PERFORM public.lock_youtube_admission();
  IF (SELECT dispatch_paused FROM public.youtube_status_control WHERE youtube_status_control.id) THEN RETURN NULL; END IF;
  IF p_kind='lookup' THEN RETURN NULL; END IF;
  allowed:=public.reserve_reverse_collaborator_feature(p_kind,p_key,p_limit);
  IF NOT coalesce(allowed,false) THEN RETURN NULL; END IF;
  permit:=public.admit_youtube_request(CASE WHEN p_kind='search' THEN 'search' ELSE 'ordinary' END,'background',p_key,p_limit);
  IF permit IS NULL THEN RAISE EXCEPTION USING ERRCODE='YT001',MESSAGE='YouTube shared quota denied'; END IF;
  RETURN permit;
EXCEPTION WHEN SQLSTATE 'YT001' THEN RETURN NULL; -- rollback feature reservation, never dispatch
END $$;
REVOKE ALL ON FUNCTION public.reserve_reverse_collaborator_v2(text,text,integer) FROM PUBLIC,anon,authenticated;


CREATE OR REPLACE FUNCTION public.complete_youtube_status_reconcile(p_generation bigint,p_frame bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='500ms' SET statement_timeout='900ms' AS $$
DECLARE f public.youtube_status_frame;
BEGIN
  PERFORM 1 FROM public.youtube_status_control WHERE id AND mode='maintenance'
    AND generation=p_generation AND NOT dispatch_paused FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO STRICT f FROM public.youtube_status_frame WHERE id FOR SHARE;
  IF f.last_frame<>p_frame OR f.reconcile_generation IS DISTINCT FROM p_generation
    OR clock_timestamp()>=to_timestamp(p_frame*30)+interval '10 seconds' THEN RETURN false; END IF;
  UPDATE public.youtube_status_control SET reconciled_generation=p_generation,reconciled_at=clock_timestamp() WHERE id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.complete_youtube_status_reconcile(bigint,bigint) FROM PUBLIC,anon,authenticated;

-- Operational barrier. The caller must verify compatible producers and drain
-- outside SQL; this function verifies the enforceable fresh-day conditions.
CREATE OR REPLACE FUNCTION public.set_youtube_status_mode(
  p_generation bigint,p_mode text,p_paused boolean,p_drained boolean DEFAULT false
) RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='1s' SET statement_timeout='5s' AS $$
DECLARE ctl public.youtube_status_control; t timestamptz; d date; lo timestamptz; live_count integer;
BEGIN
  PERFORM public.lock_youtube_admission();
  SELECT * INTO STRICT ctl FROM public.youtube_status_control WHERE youtube_status_control.id FOR UPDATE;
  IF p_generation IS DISTINCT FROM ctl.generation OR p_mode IS NULL OR p_paused IS NULL
    OR p_mode NOT IN ('legacy','fast','fallback','maintenance') THEN RAISE EXCEPTION 'invalid mode transition'; END IF;
  t:=clock_timestamp(); d:=(t AT TIME ZONE 'America/Los_Angeles')::date;
  lo:=d::timestamp AT TIME ZONE 'America/Los_Angeles';
  IF ctl.strict_since IS NOT NULL AND p_mode='legacy' THEN RAISE EXCEPTION 'legacy rollback forbidden after activation'; END IF;
  IF (p_mode<>ctl.mode OR (ctl.dispatch_paused AND NOT p_paused)) AND NOT p_drained
    AND NOT (p_mode='maintenance' AND p_paused) THEN
    RAISE EXCEPTION 'producer drain must be verified before opening a generation';
  END IF;
  IF ctl.mode='maintenance' AND p_mode IN ('fast','fallback') AND (
    ctl.reconciled_generation IS DISTINCT FROM ctl.generation OR ctl.reconciled_at<t-interval '10 minutes') THEN
    RAISE EXCEPTION 'maintenance recovery requires a completed finite reconciliation';
  END IF;
  IF ctl.strict_since IS NULL AND p_mode<>'legacy' THEN
    IF NOT ctl.dispatch_paused OR ctl.dispatch_paused_at IS NULL OR ctl.dispatch_paused_at>lo-interval '35 seconds'
      OR t<lo+interval '2 minutes' OR t>lo+interval '10 minutes' OR NOT p_drained THEN
      RAISE EXCEPTION 'strict cutover requires a drained fresh Pacific day after reset overlap';
    END IF;
    SELECT count(*) INTO live_count FROM (SELECT 1 FROM public.stream
      WHERE platform='youtube' AND status='live' AND actual_start_at IS NOT NULL LIMIT 1001) v;
    IF live_count>1000 THEN RAISE EXCEPTION 'activation evidence initialization exceeds bound'; END IF;
    UPDATE public.stream SET youtube_evidence=1
      WHERE platform='youtube' AND status='live' AND actual_start_at IS NOT NULL
        AND isfinite(actual_start_at) AND actual_end_at IS NULL AND youtube_evidence=0;
    ctl.strict_since:=d;
  END IF;
  UPDATE public.youtube_status_control SET mode=p_mode,generation=ctl.generation+1,
    entered_at=CASE WHEN mode<>p_mode THEN t ELSE entered_at END,strict_since=ctl.strict_since,
    dispatch_paused=p_paused,
    dispatch_paused_at=CASE WHEN p_paused AND NOT ctl.dispatch_paused THEN t
      WHEN p_paused THEN ctl.dispatch_paused_at ELSE NULL END WHERE id;
  -- Bounded daily history; retain both overlap dates and 90 reporting days.
  DELETE FROM public.youtube_admission_day WHERE usage_date<d-90;
  RETURN ctl.generation+1;
END $$;
REVOKE ALL ON FUNCTION public.set_youtube_status_mode(bigint,text,boolean,boolean) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE VIEW public.youtube_quota_report WITH (security_invoker=true) AS
  SELECT usage_date,api_key_suffix,units_used::bigint,calls_count::bigint
  FROM public.youtube_quota_usage q
  WHERE NOT EXISTS(SELECT 1 FROM public.youtube_status_control c WHERE c.strict_since IS NOT NULL AND q.usage_date>=c.strict_since)
  UNION ALL SELECT usage_date,'shared', (ordinary+status)::bigint,(ordinary+status+search)::bigint
  FROM public.youtube_admission_day;
REVOKE ALL ON public.youtube_quota_report FROM PUBLIC,anon,authenticated;
DO $roles$ DECLARE r text; f regprocedure; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.youtube_status_control,public.youtube_status_frame,public.youtube_admission_day,public.youtube_quota_report FROM %I',r);
      FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='public' AND (p.proname IN ('youtube_charge_dates','admit_youtube_request','youtube_accounted_units',
          'youtube_snapshot_state','apply_youtube_status','lock_youtube_admission','youtube_legacy_dispatch_allowed','set_youtube_status_mode','complete_youtube_status_reconcile','youtube_dispatch_receipt','youtube_status_receipt')
          OR p.proname IN ('claim_watch_youtube_status_v2','claim_watch_youtube_video_status_v2','reserve_youtube_comments_v2',
            'reserve_reverse_collaborator_v2','claim_watch_youtube_status_feature','claim_watch_youtube_video_status_feature',
            'reserve_youtube_comments_feature','reserve_reverse_collaborator_feature')) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',f,r);
      END LOOP;
    END IF;
  END LOOP;
END $roles$;
COMMIT;
