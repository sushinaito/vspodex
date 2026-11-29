-- Hand-apply before deploying the worker. No stored window to renew/reset.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';

-- Persisted host timestamps survive restarts. Viewer demand and repeated
-- collaborator writes cannot turn this into ten minutes from the latest visit.
CREATE OR REPLACE FUNCTION public.external_live_start_window_until(person uuid)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY INVOKER
SET search_path=pg_catalog,public AS $fn$
  SELECT max(h.actual_start_at+interval '10 minutes')
  FROM public.stream_collaborator sc
  JOIN public.stream h ON h.id=sc.stream_id
  JOIN public.channel c ON c.id=h.channel_id
  WHERE sc.external_streamer_id=person AND sc.review_status<>'rejected'
    AND h.status='live' AND NOT h.is_hidden
    AND c.is_active AND c.review_status='approved'
    AND h.actual_start_at<=now()
    AND h.actual_start_at>now()-interval '10 minutes'
$fn$;
REVOKE ALL ON FUNCTION public.external_live_start_window_until(uuid) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.request_external_live_event(person uuid,wanted_platform text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE fast_until timestamptz;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN; END IF;
  fast_until:=public.external_live_start_window_until(person);
  INSERT INTO external_streamer_live_state AS q(external_streamer_id,platform,account_key,wanted_until,event_until)
  SELECT person,a.platform,a.account_key,now()+interval '1 hour',now()+interval '1 hour' FROM external_live_accounts(person) a
  WHERE wanted_platform IS NULL OR a.platform=wanted_platform
  ON CONFLICT(external_streamer_id,platform) DO UPDATE SET
    account_key=EXCLUDED.account_key,
    current_stream_id=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.current_stream_id END,
    broadcast_id=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.broadcast_id END,
    archive_pending=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.archive_pending ELSE false END,
    state=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.state ELSE 'checking' END,
    checked_at=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.checked_at END,
    last_attempt_at=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.last_attempt_at END,
    lease_token=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.lease_token END,
    lease_until=CASE WHEN q.account_key=EXCLUDED.account_key THEN q.lease_until END,
    revision=q.revision+CASE WHEN q.account_key=EXCLUDED.account_key THEN 0 ELSE 1 END,
    event_until=EXCLUDED.event_until,wanted_until=GREATEST(q.wanted_until,EXCLUDED.wanted_until),
    next_check_at=CASE WHEN q.account_key<>EXCLUDED.account_key THEN now()
      ELSE LEAST(q.next_check_at,GREATEST(now(),COALESCE(q.last_attempt_at,'-infinity')+
        CASE WHEN q.failures>0 THEN interval '20 minutes'
          WHEN GREATEST(now(),COALESCE(q.last_attempt_at,'-infinity')+interval '30 seconds')<fast_until
            THEN interval '30 seconds'
          ELSE interval '2 minutes' END)) END;
END $fn$;
REVOKE ALL ON FUNCTION public.request_external_live_event(uuid,text) FROM PUBLIC,anon,authenticated;

-- Providers can publish live status before they fill in the actual start.
-- Corrections only wake discovery while the corrected original window is live.
DROP TRIGGER IF EXISTS external_live_host_signal ON public.stream;
CREATE TRIGGER external_live_host_signal AFTER UPDATE OF status,actual_start_at ON public.stream
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR (
    NEW.status='live' AND OLD.actual_start_at IS DISTINCT FROM NEW.actual_start_at
    AND NEW.actual_start_at<=now() AND NEW.actual_start_at>now()-interval '10 minutes'
  )) EXECUTE FUNCTION public.external_live_signal();

-- Keep legacy observation writers on the same startup cadence as the worker.
-- Fresh evidence still increments revision to fence an in-flight older result.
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
      revision=revision+1,next_check_at=CASE
        WHEN failures>0 THEN next_check_at
        WHEN GREATEST(now(),last_attempt_at+interval '30 seconds')
            <public.external_live_start_window_until(external_streamer_id)
          THEN GREATEST(now(),last_attempt_at+interval '30 seconds')
        ELSE now()+interval '2 minutes' END
    WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform::text
      AND account_key=account AND current_stream_id=NEW.id AND checked_at<=NEW.last_polled_at;
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_observation() FROM PUBLIC,anon,authenticated;
COMMIT;
