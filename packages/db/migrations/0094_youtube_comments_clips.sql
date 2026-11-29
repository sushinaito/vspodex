-- Admit visible YouTube clips from approved clip channels into the existing
-- shared comments pilot. Preserve all counters, RLS, grants and ledger locks.
-- Apply manually before deploying clip comments; replay does not reset usage.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
CREATE OR REPLACE FUNCTION public.reserve_youtube_comments(
  p_video text, p_key_suffix text, p_daily_limit integer
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public
SET lock_timeout='500ms'
SET statement_timeout='1500ms'
AS $fn$
DECLARE d date := (now() AT TIME ZONE 'America/Los_Angeles')::date; used bigint;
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
      calls_count=youtube_quota_usage.calls_count+1,updated_at=now();
  RETURN 'ok';
END $fn$;
REVOKE ALL ON FUNCTION public.reserve_youtube_comments(text,text,integer) FROM PUBLIC,anon,authenticated;
COMMIT;
