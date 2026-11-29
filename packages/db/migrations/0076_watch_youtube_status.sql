-- Apply by hand before the web release. No worker or scheduler is involved.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

ALTER TABLE public.external_stream
  ADD COLUMN IF NOT EXISTS watch_status_checked_at timestamptz;

CREATE TABLE IF NOT EXISTS public.watch_youtube_status_budget (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  usage_date date NOT NULL,
  units_reserved integer NOT NULL CHECK (units_reserved BETWEEN 0 AND 1500),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.watch_youtube_status_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.watch_youtube_status_budget FROM PUBLIC, anon, authenticated;

-- Atomic cross-process admission; release all locks before making HTTP calls.
-- Each claim reserves exactly one batch and records its real API-key suffix.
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
  UPDATE watch_youtube_status_budget b
    SET usage_date=v_day,
      units_reserved=CASE WHEN b.usage_date<v_day THEN 1 ELSE b.units_reserved+1 END,
      updated_at=now()
    WHERE b.id AND (b.usage_date<v_day OR (b.usage_date=v_day AND b.units_reserved<1500));
  IF NOT FOUND THEN RETURN; END IF;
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
REVOKE EXECUTE ON FUNCTION public.claim_watch_youtube_status(uuid,text,integer)
  FROM PUBLIC, anon, authenticated;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['grok_second_pass','subtitle_runner','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.watch_youtube_status_budget FROM %I',r);
      EXECUTE format('REVOKE EXECUTE ON FUNCTION public.claim_watch_youtube_status(uuid,text,integer) FROM %I',r);
    END IF;
  END LOOP;
END $$;
COMMIT;
