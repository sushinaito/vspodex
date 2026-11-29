-- Apply manually after 0097 and before the consuming web/worker deployment.
-- No data rewrite, new tables, or mode/lease activation. The versioned RPC
-- fails closed if consuming code is deployed before this migration. 0097's
-- original RPC stays available until old binaries have drained.
BEGIN;

-- Writer lock order: status-mode barrier (YouTube), channel, polling link,
-- sorted video identity advisory locks, sorted stream rows. The channel lock
-- covers orphan reconciliation and serializes metadata + cadence decisions.
-- Poll admission keeps its existing try-advisory lock/token fences outside
-- this protocol. A lease is dispatch ownership, not a ban on WebSub updates.
CREATE OR REPLACE FUNCTION public.lock_channel_snapshot(p_channel uuid,p_platform text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE active boolean := false;
BEGIN
  IF p_platform='youtube' THEN
    SELECT mode<>'legacy' INTO STRICT active FROM public.youtube_status_control
      WHERE youtube_status_control.id FOR SHARE;
  END IF;
  PERFORM 1 FROM public.channel WHERE id=p_channel FOR UPDATE;
  PERFORM 1 FROM public.channel_platform_link
    WHERE channel_id=p_channel AND platform::text=p_platform
    ORDER BY platform,platform_channel_id FOR UPDATE;
  RETURN active;
END $$;
REVOKE ALL ON FUNCTION public.lock_channel_snapshot(uuid,text) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.youtube_snapshot_state_v2(p_items jsonb,p_channel uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE active boolean; item jsonb; result jsonb;
BEGIN
  IF jsonb_typeof(p_items)<>'array' OR jsonb_array_length(p_items)>10000 THEN
    RAISE EXCEPTION 'invalid YouTube snapshot';
  END IF;
  active := public.lock_channel_snapshot(p_channel,'youtube');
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
        THEN jsonb_build_array(s.actual_start_at,s.actual_end_at,s.has_archive) END AS retained,
      CASE WHEN NOT active AND s.status='ended' AND s.actual_end_at IS NOT NULL
        AND i.value->>8='live' AND i.value->>6 IS NULL AND i.value->>9 IS NULL
        THEN jsonb_build_array(s.actual_end_at,s.concurrent_viewers) END AS rejected_live
    FROM public.stream s JOIN jsonb_array_elements(p_items) WITH ORDINALITY i(value,ord)
      ON s.platform_video_id=i.value->>0 WHERE s.platform='youtube'
  ) SELECT coalesce(jsonb_agg(jsonb_build_array(id,input_index,state,flags,visible_diff)
      || CASE WHEN hidden_reason IS NOT NULL OR retained IS NOT NULL OR rejected_live IS NOT NULL THEN jsonb_build_array(hidden_reason) ELSE '[]'::jsonb END
      || CASE WHEN retained IS NOT NULL OR rejected_live IS NOT NULL THEN jsonb_build_array(retained) ELSE '[]'::jsonb END
      || CASE WHEN rejected_live IS NOT NULL THEN jsonb_build_array(rejected_live) ELSE '[]'::jsonb END
    ORDER BY platform_video_id),'[]'::jsonb) INTO result FROM compared;
  RETURN jsonb_build_object('active',active,'rows',result);
END $$;
REVOKE ALL ON FUNCTION public.youtube_snapshot_state_v2(jsonb,uuid) FROM PUBLIC,anon,authenticated;

-- One compact RPC for either the quota-free retirement sweep (NULL inputs)
-- or the at-most-50 IDs already fetched by the by-ID reconciliation sweep.
-- Keep candidate IDs server-side; fresh predicates below run after all locks.
CREATE OR REPLACE FUNCTION public.reconcile_scheduled_streams(p_attempted uuid[],p_gone uuid[])
RETURNS TABLE(twitch_segments_hidden integer,youtube_noshows_hidden integer,upstream_gone_hidden integer)
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE ids uuid[]; target record; policy text;
BEGIN
  twitch_segments_hidden := 0; youtube_noshows_hidden := 0; upstream_gone_hidden := 0;
  IF coalesce(cardinality(p_attempted),0)>50 OR coalesce(cardinality(p_gone),0)>50
    OR (p_attempted IS NULL AND p_gone IS NOT NULL)
    OR (p_gone IS NOT NULL AND NOT p_gone <@ p_attempted) THEN
    RAISE EXCEPTION 'invalid reconciliation batch';
  END IF;
  SELECT mode INTO STRICT policy FROM public.youtube_status_control WHERE id FOR SHARE;
  IF p_attempted IS NULL THEN
    SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO ids FROM (
      SELECT id FROM public.stream WHERE status='scheduled' AND NOT is_hidden AND hidden_reason IS NULL
        AND ((platform='twitch' AND platform_video_id LIKE 'schedule:%')
          OR (platform='youtube' AND scheduled_start_at < now()-interval '7 days'))
      ORDER BY scheduled_start_at NULLS FIRST,id LIMIT 200
    ) candidates;
  ELSE
    ids := p_attempted;
  END IF;
  -- Lock every affected channel before any stream, including multi-channel
  -- sweeps. All snapshot/lease writers take channel before link/stream.
  FOR target IN SELECT DISTINCT channel_id,platform::text AS platform
    FROM public.stream WHERE id=ANY(ids) ORDER BY channel_id,platform::text LOOP
    PERFORM public.lock_channel_snapshot(target.channel_id,target.platform);
  END LOOP;
  FOR target IN SELECT platform_video_id FROM public.stream
    WHERE id=ANY(ids) AND platform='youtube' ORDER BY platform_video_id LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('youtube-stream:'||target.platform_video_id,97002));
  END LOOP;
  PERFORM id FROM public.stream WHERE id=ANY(ids) ORDER BY platform,platform_video_id FOR UPDATE;
  IF p_attempted IS NULL THEN
    WITH hidden AS (
      UPDATE public.stream SET is_hidden=true,
        hidden_reason=CASE WHEN platform='youtube' THEN 'youtube_no_show' ELSE 'twitch_schedule_placeholder' END,
        updated_at=now()
      WHERE id=ANY(ids) AND status='scheduled' AND NOT is_hidden AND hidden_reason IS NULL
        AND ((platform='twitch' AND platform_video_id LIKE 'schedule:%')
          OR (platform='youtube' AND scheduled_start_at < now()-interval '7 days'))
      RETURNING platform
    ) SELECT count(*) FILTER(WHERE platform='twitch')::int,
        count(*) FILTER(WHERE platform='youtube')::int
      INTO twitch_segments_hidden,youtube_noshows_hidden FROM hidden;
  ELSE
    IF policy='legacy' THEN
      UPDATE public.stream SET is_hidden=true,hidden_reason='upstream_gone',updated_at=now()
      WHERE id=ANY(p_gone) AND id=ANY(ids) AND platform='youtube' AND status='scheduled'
        AND (hidden_reason IS NULL OR hidden_reason='youtube_no_show')
        -- The HTTP lookup predates these locks. A newer snapshot can keep
        -- status='scheduled' while rescheduling the stream or refreshing it.
        -- Revalidate staleScheduledSelector's eligibility on the locked row;
        -- keep these thresholds aligned with that selector's default policy.
        AND scheduled_start_at < now()-interval '3 hours'
        AND ((NOT is_hidden AND updated_at < now()-interval '6 hours')
          OR (is_hidden AND hidden_reason='youtube_no_show'
            AND updated_at < now()-interval '24 hours'
            AND scheduled_start_at > now()-interval '30 days'))
        AND EXISTS (SELECT 1 FROM public.channel c WHERE c.id=stream.channel_id
          AND c.is_active AND c.review_status='approved');
      GET DIAGNOSTICS upstream_gone_hidden = ROW_COUNT;
    END IF;
    UPDATE public.stream SET updated_at=now()
      WHERE id=ANY(ids) AND platform='youtube' AND status='scheduled';
  END IF;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION public.reconcile_scheduled_streams(uuid[],uuid[]) FROM PUBLIC,anon,authenticated;

COMMIT;
