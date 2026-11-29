-- Apply manually before deploying the matching worker. Replaces only
-- apply_youtube_status: same signature, settings, lock order and privileges.
-- No table, column, grant, backfill or mode change.
--
-- Adds a `withdrawn` item that ends an eligible row whose video can no longer
-- be shown publicly and hides it as upstream_gone, which the full snapshot
-- writer clears again when the archive later appears public:
--   reason 'ended'  the provider returned the video for the expected owner, not
--                   publicly embeddable (unlisted, private, non-embeddable or
--                   failed upload), with a valid actual start and end. Provider
--                   evidence: records both times and evidence 2.
--   reason 'absent' a LIVE row whose video every successful response has left
--                   out for fifteen continuous minutes (private or deleted).
--                   The end is the first omitting response, clamped to the
--                   stored start and this commit (deferred while that start is
--                   later than this commit). The stored start and evidence
--                   level are kept: no provider end is invented, and a later
--                   public end still replaces this one.
-- Withdrawn items carry no top-level start, so the 0097 function skips them:
-- a worker deployed before this migration changes nothing. An unapplied
-- provider end stays pending (degraded); an absence stays a settled omission
-- and is re-sent, so readiness alone does not show that 0107 is missing.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='15s';

CREATE OR REPLACE FUNCTION public.apply_youtube_status(p_generation bigint,p_items jsonb,p_frame bigint)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public
SET lock_timeout='500ms' SET statement_timeout='2800ms' AS $$
DECLARE ctl public.youtube_status_control; item jsonb; previous public.stream;
  started timestamptz; ended timestamptz; evidence integer; next_status public.stream_status;
  unhide boolean; changes integer:=0; t timestamptz:=clock_timestamp(); reason text;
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
    IF jsonb_typeof(item->'withdrawn')='object' THEN
      reason:=item->'withdrawn'->>'reason';
      started:=(item->'withdrawn'->>'start')::timestamptz; ended:=(item->'withdrawn'->>'end')::timestamptz;
      IF ended IS NULL OR NOT isfinite(ended) OR reason IS NULL OR reason NOT IN ('ended','absent')
        OR (reason='ended' AND (started IS NULL OR NOT isfinite(started) OR ended<started))
        OR (reason='absent' AND started IS NOT NULL) THEN CONTINUE; END IF;
      SELECT s.* INTO previous FROM public.stream s
        JOIN public.channel c ON c.id=s.channel_id
        JOIN public.channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
        WHERE s.platform='youtube' AND s.platform_video_id=item->>'video'
          AND l.platform_channel_id=item->>'channel' AND c.is_active AND c.review_status='approved'
        FOR UPDATE OF s;
      -- Only a visible row still awaiting its end. Never touch a hidden row:
      -- a moderator hide and an automatic no-show both stay as they are.
      IF NOT FOUND OR previous.is_hidden OR previous.youtube_evidence>=2
        OR previous.status NOT IN ('scheduled','live')
        OR (reason='absent' AND previous.status<>'live') THEN CONTINUE; END IF;
      IF reason='absent' THEN
        started:=previous.actual_start_at;
        -- A future or non-finite stored start cannot bound the end yet: defer.
        IF started IS NOT NULL AND (NOT isfinite(started) OR started>t) THEN CONTINUE; END IF;
        ended:=LEAST(t,GREATEST(ended,coalesce(started,ended)));
      END IF;
      IF started IS NOT NULL AND ended<started THEN CONTINUE; END IF;
      UPDATE public.stream SET status='ended'::public.stream_status,actual_start_at=started,actual_end_at=ended,
        youtube_evidence=CASE WHEN reason='ended' THEN 2 ELSE youtube_evidence END,concurrent_viewers=NULL,
        is_hidden=true,hidden_reason='upstream_gone',updated_at=t WHERE id=previous.id;
      INSERT INTO public.stream_status_history(stream_id,from_status,to_status)
        VALUES(previous.id,previous.status,'ended'::public.stream_status);
      changes:=changes+1;
      CONTINUE;
    END IF;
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

COMMIT;
