-- 0116: the watch-page YouTube status claim skips rejected mentions.
--
-- #1333 made every web display path hide a stream_collaborator row whose own
-- review_status is 'rejected' (a credit, an absence, a mislinked name), while
-- pending rows still inherit the external identity's approval. The claim that
-- picks scheduled guest broadcasts for a budgeted videos.list check still
-- accepted any mention, so a live host whose only mention of an approved
-- guest was rejected could spend a check on a waiting room nobody sees.
--
-- Only that predicate changes; both functions are otherwise byte-identical to
-- 0097 (verified against the live definitions before authoring). The _v2
-- wrapper calls _feature and needs no change. The video-scoped claims already
-- filter rejected rows. Quota: fewer or equal YouTube units; no new query.
--
-- Hand-applied (docs/runbook-migrations.md). Idempotent: CREATE OR REPLACE
-- keeps owner and ACL; the REVOKEs restate 0097's deny-all grants.
-- Ordering: replaying 0097 restores the unfiltered EXISTS, so any replay of
-- 0097 must be followed by this file again.
BEGIN;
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
          -- A pending mention inherits account approval; a rejected one is
          -- hidden on the watch page (#1333), so it must not spend a check.
          AND sc.review_status<>'rejected'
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
          -- A pending mention inherits account approval; a rejected one is
          -- hidden on the watch page (#1333), so it must not spend a check.
          AND sc.review_status<>'rejected'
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
REVOKE ALL ON FUNCTION public.claim_watch_youtube_status(uuid,text,integer) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.claim_watch_youtube_status_feature(uuid,text,integer) FROM PUBLIC,anon,authenticated;
COMMIT;
