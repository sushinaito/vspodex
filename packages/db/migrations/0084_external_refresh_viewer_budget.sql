-- Viewer reservations are subsets of the existing provider ceilings.
-- Apply before web/worker code. No new public grants or provider cadence.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
CREATE TABLE IF NOT EXISTS public.external_refresh_viewer_budget (
  platform text PRIMARY KEY CHECK(platform IN ('youtube','twitch')),
  usage_date date NOT NULL,
  units_reserved integer NOT NULL CHECK(units_reserved>=0 AND units_reserved<=CASE WHEN platform='youtube' THEN 500 ELSE 48 END)
);
ALTER TABLE public.external_refresh_viewer_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.external_refresh_viewer_budget FROM PUBLIC,anon,authenticated;

-- One atomic admission shared by worker discovery and legacy watched videos.
-- Caller decides priority from persisted approved host relationships, never a URL parameter.
CREATE OR REPLACE FUNCTION public.reserve_external_refresh(p_platform text,p_units integer,p_viewer boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE d date; admitted boolean;
BEGIN
  IF p_platform IS NULL OR p_units IS NULL OR p_viewer IS NULL OR NOT (p_platform='youtube' AND p_units IN (1,4) OR p_platform='twitch' AND p_units=4) THEN RETURN false; END IF;
  d:=CASE WHEN p_platform='youtube' THEN (now() AT TIME ZONE 'America/Los_Angeles')::date ELSE current_date END;
  BEGIN
    IF p_viewer THEN
      INSERT INTO external_refresh_viewer_budget AS b VALUES(p_platform,d,p_units)
      ON CONFLICT(platform) DO UPDATE SET usage_date=d,
        units_reserved=CASE WHEN b.usage_date<d THEN p_units ELSE b.units_reserved+p_units END
      WHERE b.usage_date<d OR (b.usage_date=d AND b.units_reserved+p_units<=CASE WHEN p_platform='youtube' THEN 500 ELSE 48 END)
      RETURNING true INTO admitted;
      IF NOT COALESCE(admitted,false) THEN RETURN false; END IF;
    END IF;
    admitted:=false;
    IF p_platform='youtube' THEN
      INSERT INTO youtube_live_refresh_budget AS b(id,usage_date,units_reserved) VALUES(true,d,p_units)
      ON CONFLICT(id) DO UPDATE SET usage_date=d,updated_at=now(),
        units_reserved=CASE WHEN b.usage_date<d THEN p_units ELSE b.units_reserved+p_units END
      WHERE b.usage_date<d OR (b.usage_date=d AND b.units_reserved+p_units<=5000)
      RETURNING true INTO admitted;
    ELSE
      UPDATE external_live_control SET twitch_day=d,
        twitch_requests=CASE WHEN twitch_day<d THEN p_units ELSE twitch_requests+p_units END
      WHERE enabled AND (twitch_day<d OR (twitch_day=d AND twitch_requests+p_units<=512)) RETURNING true INTO admitted;
    END IF;
    IF NOT COALESCE(admitted,false) THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='refresh budget denied'; END IF;
    RETURN true;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN RETURN false; -- undo viewer debit when total admission fails
  END;
END $fn$;
REVOKE ALL ON FUNCTION public.reserve_external_refresh(text,integer,boolean) FROM PUBLIC,anon,authenticated;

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
  v_day date := (now() AT TIME ZONE 'America/Los_Angeles')::date;
  v_used bigint;
BEGIN
  IF p_key_suffix IS NULL OR length(p_key_suffix) <> 6
    OR p_daily_limit IS NULL OR p_daily_limit <= 0 OR p_daily_limit > 60000 THEN
    RETURN;
  END IF;

  -- Row locks prevent duplicate HTTP across simultaneous host/viewer requests.
  SELECT array_agg(d.id) INTO v_ids FROM (
    SELECT es.id FROM external_stream es
    JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.platform='youtube' AND es.status='scheduled' AND es.expires_at>now()
      AND es.platform_video_id ~ '^[A-Za-z0-9_-]{11}$'
      AND x.review_status='approved'
      AND COALESCE(CASE WHEN x.platform='youtube' THEN x.platform_channel_id
        WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END,'') ~ '^UC[A-Za-z0-9_-]{22}$'
      AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=now()-interval '2 minutes')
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
  UPDATE external_stream es SET watch_status_checked_at=now() WHERE es.id=ANY(v_ids);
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
      updated_at=now()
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
      calls_count=youtube_quota_usage.calls_count+1, updated_at=now();

  RETURN QUERY SELECT es.id,es.platform_video_id,
    CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END,
    es.watch_status_checked_at::text
    FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.id=ANY(v_ids);
END;
$$;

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
  v_day date := (now() AT TIME ZONE 'America/Los_Angeles')::date;
  v_used bigint;
BEGIN
  IF p_video_id IS NULL OR p_video_id !~ '^[A-Za-z0-9_-]{11}$'
    OR p_key_suffix IS NULL OR length(p_key_suffix) <> 6
    OR p_daily_limit IS NULL OR p_daily_limit <= 0 OR p_daily_limit > 60000 THEN
    RETURN;
  END IF;

  SELECT array_agg(d.id) INTO v_ids FROM (
    SELECT es.id FROM external_stream es
    JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.platform='youtube' AND es.platform_video_id=p_video_id
      AND es.status IN ('scheduled','live') AND es.expires_at>now()
      AND x.review_status='approved'
      AND COALESCE(CASE WHEN x.platform='youtube' THEN x.platform_channel_id
        WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END,'') ~ '^UC[A-Za-z0-9_-]{22}$'
      AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=now()-interval '20 minutes')
      AND NOT EXISTS (SELECT 1 FROM stream dup
        WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
    ORDER BY es.id
    LIMIT 1 FOR UPDATE OF es SKIP LOCKED
  ) d;
  IF v_ids IS NULL THEN RETURN; END IF;

  UPDATE external_stream es SET watch_status_checked_at=now() WHERE es.id=ANY(v_ids);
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
      updated_at=now()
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
      calls_count=youtube_quota_usage.calls_count+1, updated_at=now();

  RETURN QUERY SELECT es.id,es.platform_video_id,
    CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END,
    es.watch_status_checked_at::text
    FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
    WHERE es.id=ANY(v_ids);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_watch_youtube_status(uuid,text,integer), public.claim_watch_youtube_video_status(text,text,integer) FROM PUBLIC,anon,authenticated;
DO $roles$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.external_refresh_viewer_budget FROM %I',r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.reserve_external_refresh(text,integer,boolean) FROM %I',r);
    END IF;
  END LOOP;
END $roles$;
COMMIT;
