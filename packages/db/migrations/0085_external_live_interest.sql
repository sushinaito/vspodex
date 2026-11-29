-- Viewer demand cannot accelerate checks or failure backoff. Trusted events
-- come only from persisted host relationships and existing internal writers.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
ALTER TABLE public.external_streamer_live_state ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
ALTER TABLE public.external_streamer_live_state ADD COLUMN IF NOT EXISTS event_until timestamptz;

CREATE OR REPLACE FUNCTION public.request_external_live(person uuid,wanted_platform text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN; END IF;
  INSERT INTO external_streamer_live_state AS q(external_streamer_id,platform,account_key,wanted_until)
  SELECT person,a.platform,a.account_key,now()+interval '20 minutes' FROM external_live_accounts(person) a
  WHERE wanted_platform IS NULL OR a.platform=wanted_platform
  ON CONFLICT(external_streamer_id,platform) DO UPDATE SET
    wanted_until=GREATEST(q.wanted_until,now()+interval '20 minutes'),requested_at=now()
  WHERE q.account_key=EXCLUDED.account_key
    AND q.requested_at<=now()-interval '20 minutes'
    AND COALESCE(q.checked_at,'-infinity')<=now()-interval '20 minutes'
    AND COALESCE(q.last_attempt_at,'-infinity')<=now()-interval '20 minutes';
  -- Do not pull next_check_at forward, extend a lease, reset failures, or turn
  -- a read into a continuing one-hour subscription. Account changes are events.
END $fn$;
REVOKE ALL ON FUNCTION public.request_external_live(uuid,text) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.request_external_live_event(person uuid,wanted_platform text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN; END IF;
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
        CASE WHEN q.failures>0 THEN interval '20 minutes' ELSE interval '2 minutes' END)) END;
END $fn$;
REVOKE ALL ON FUNCTION public.request_external_live_event(uuid,text) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.external_live_signal()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE person uuid; host uuid;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.external_live_control WHERE enabled) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='stream_collaborator' THEN
    person:=NEW.external_streamer_id; host:=NEW.stream_id;
    IF person IS NOT NULL AND NEW.review_status<>'rejected' AND EXISTS(
      SELECT 1 FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
      WHERE s.id=host AND NOT s.is_hidden AND s.status='live' AND c.is_active AND c.review_status='approved'
    ) THEN PERFORM public.request_external_live_event(person); END IF;
  ELSIF TG_TABLE_NAME='stream' THEN
    IF NEW.status NOT IN ('live','ended') OR NEW.is_hidden OR NOT EXISTS(SELECT 1 FROM channel c WHERE c.id=NEW.channel_id AND c.is_active AND c.review_status='approved') THEN RETURN NEW; END IF;
    FOR person IN SELECT DISTINCT sc.external_streamer_id FROM public.stream_collaborator sc
      JOIN public.channel c ON c.id=NEW.channel_id
      WHERE sc.stream_id=NEW.id AND sc.external_streamer_id IS NOT NULL AND sc.review_status<>'rejected'
        AND c.is_active AND c.review_status='approved'
    LOOP PERFORM public.request_external_live_event(person); END LOOP;
  ELSIF TG_TABLE_NAME='external_streamer' THEN
    IF EXISTS(SELECT 1 FROM public.external_streamer_live_state WHERE external_streamer_id=NEW.id)
      OR EXISTS(SELECT 1 FROM public.stream_collaborator sc JOIN public.stream s ON s.id=sc.stream_id
        WHERE sc.external_streamer_id=NEW.id AND s.status='live' AND NOT s.is_hidden)
    THEN PERFORM public.request_external_live_event(NEW.id); END IF;
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_signal() FROM PUBLIC, anon, authenticated;

-- Shorten any pre-release 36-hour event windows without renewing interest.
UPDATE public.external_streamer_live_state SET event_until=event_until-interval '35 hours'
  WHERE event_until>now()+interval '1 hour';

DROP TRIGGER IF EXISTS external_live_host_signal ON public.stream;
CREATE TRIGGER external_live_host_signal AFTER UPDATE OF status ON public.stream
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.external_live_signal();
DO $roles$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['service_role','grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.request_external_live_event(uuid,text) FROM %I',r);
    END IF;
  END LOOP;
END $roles$;
COMMIT;
