-- Keep pending shared-host resolution when a reviewer publishes fresh evidence.
-- Requires 0080. No new polling cadence, quota ceiling, table or grants.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';
CREATE OR REPLACE FUNCTION public.external_live_observation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE account text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.external_live_control WHERE enabled) THEN RETURN NEW; END IF;
  SELECT a.account_key INTO account FROM public.external_live_accounts(NEW.external_streamer_id) a
    WHERE a.platform=NEW.platform::text;
  IF account IS NULL OR NEW.last_polled_at IS NULL OR NEW.last_polled_at<now()-interval '5 minutes'
    OR NEW.last_polled_at>now()+interval '1 minute' THEN RETURN NEW; END IF;
  IF NEW.status='live' AND NEW.actual_start_at IS NOT NULL AND NEW.expires_at>now() THEN
    INSERT INTO public.external_streamer_live_state AS prior
      (external_streamer_id,platform,account_key,current_stream_id,state,checked_at,next_check_at,wanted_until)
    VALUES (NEW.external_streamer_id,NEW.platform::text,account,NEW.id,'live',NEW.last_polled_at,
      now()+interval '20 minutes',now()+interval '1 hour')
    ON CONFLICT(external_streamer_id,platform) DO UPDATE SET
      current_stream_id=NEW.id,state='live',checked_at=NEW.last_polled_at,revision=prior.revision+1,
      archive_pending=(NEW.platform::text='twitch'),
      -- A reviewer observation covers its detected host, not every queued host.
      -- Preserve an already-due request so the shared resolver can bind siblings.
      next_check_at=LEAST(prior.next_check_at,now()+interval '20 minutes')
    WHERE prior.account_key=account AND (prior.checked_at IS NULL OR NEW.last_polled_at>=prior.checked_at)
      AND NOT EXISTS(SELECT 1 FROM public.external_stream x WHERE x.id=prior.current_stream_id
        AND x.actual_start_at>NEW.actual_start_at);
    IF EXISTS(SELECT 1 FROM public.external_streamer_live_state q WHERE q.external_streamer_id=NEW.external_streamer_id
      AND q.platform=NEW.platform::text AND q.current_stream_id=NEW.id) THEN
      UPDATE public.stream_collaborator sc SET
        external_youtube_stream_id=CASE WHEN NEW.platform::text='youtube' THEN NEW.id ELSE sc.external_youtube_stream_id END,
        external_twitch_stream_id=CASE WHEN NEW.platform::text='twitch' THEN NEW.id ELSE sc.external_twitch_stream_id END
      FROM public.stream h JOIN public.channel c ON c.id=h.channel_id
      WHERE h.id=NEW.detected_via_stream_id AND sc.stream_id=h.id AND sc.external_streamer_id=NEW.external_streamer_id
        AND sc.review_status<>'rejected' AND h.status='live' AND NOT h.is_hidden AND c.is_active AND c.review_status='approved'
        AND abs(extract(epoch FROM (COALESCE(h.actual_start_at,h.scheduled_start_at)-NEW.actual_start_at)))<=21600;
    END IF;
  ELSIF NEW.status='ended' THEN
    UPDATE public.external_streamer_live_state SET state='offline',checked_at=NEW.last_polled_at,
      revision=revision+1,next_check_at=now()+interval '2 minutes'
    WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform::text
      AND account_key=account AND current_stream_id=NEW.id AND checked_at<=NEW.last_polled_at;
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_observation() FROM PUBLIC, anon, authenticated;
COMMIT;
