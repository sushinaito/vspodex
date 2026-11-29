-- Additive, disabled by default. Apply before enabling EXTERNAL_LIVE_PAGES_ENABLED.
-- Destinations are identities; this table tracks only refresh work/current evidence.
BEGIN;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE public.stream_collaborator ADD COLUMN IF NOT EXISTS external_youtube_stream_id uuid REFERENCES public.external_stream(id) ON DELETE SET NULL;
ALTER TABLE public.stream_collaborator ADD COLUMN IF NOT EXISTS external_twitch_stream_id uuid REFERENCES public.external_stream(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS public.external_live_control (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  enabled boolean NOT NULL DEFAULT false,
  twitch_day date NOT NULL DEFAULT current_date,
  twitch_requests integer NOT NULL DEFAULT 0 CHECK (twitch_requests BETWEEN 0 AND 512)
);
INSERT INTO public.external_live_control(id) VALUES (true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.external_streamer_live_state (
  external_streamer_id uuid NOT NULL REFERENCES public.external_streamer(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('youtube','twitch')),
  account_key text NOT NULL CHECK (length(account_key) BETWEEN 1 AND 256),
  current_stream_id uuid REFERENCES public.external_stream(id) ON DELETE SET NULL,
  broadcast_id text,
  archive_pending boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'checking' CHECK (state IN ('checking','live','offline','unavailable')),
  checked_at timestamptz,
  requested_at timestamptz NOT NULL DEFAULT now(),
  next_check_at timestamptz NOT NULL DEFAULT now(),
  wanted_until timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  revision bigint NOT NULL DEFAULT 0,
  failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 100),
  PRIMARY KEY (external_streamer_id, platform)
);
CREATE INDEX IF NOT EXISTS external_live_due_idx ON public.external_streamer_live_state(next_check_at);
ALTER TABLE public.external_live_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_streamer_live_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.external_live_control, public.external_streamer_live_state FROM PUBLIC, anon, authenticated;
-- Existing reviewers read through their existing product tables; they cannot
-- claim refresh work, reset a budget or forge the shared current state.
DO $roles$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['grok_second_pass','cursor_batch_reviewer','grok_bot_corrections','subtitle_runner'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON public.external_live_control, public.external_streamer_live_state FROM %I',r);
    END IF;
  END LOOP;
END $roles$;

CREATE OR REPLACE FUNCTION public.external_live_accounts(person uuid)
RETURNS TABLE(platform text, account_key text, handle text) LANGUAGE sql STABLE
SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
  SELECT e.platform::text, COALESCE(NULLIF(e.platform_channel_id,''), NULLIF(e.platform_handle,'')), e.platform_handle
  FROM public.external_streamer e WHERE e.id=person AND e.review_status='approved'
    AND e.platform::text IN ('youtube','twitch') AND COALESCE(NULLIF(e.platform_channel_id,''),NULLIF(e.platform_handle,'')) IS NOT NULL
  UNION ALL
  SELECT e.secondary_platform::text, COALESCE(NULLIF(e.secondary_channel_id,''),NULLIF(e.secondary_handle,'')), e.secondary_handle
  FROM public.external_streamer e WHERE e.id=person AND e.review_status='approved'
    AND e.secondary_platform::text IN ('youtube','twitch') AND e.secondary_platform::text<>e.platform::text
    AND COALESCE(NULLIF(e.secondary_channel_id,''),NULLIF(e.secondary_handle,'')) IS NOT NULL
$fn$;
REVOKE ALL ON FUNCTION public.external_live_accounts(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.request_external_live(person uuid, wanted_platform text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.external_live_control WHERE enabled) THEN RETURN; END IF;
  INSERT INTO public.external_streamer_live_state AS prior(external_streamer_id,platform,account_key,wanted_until)
  SELECT person,a.platform,a.account_key,now()+interval '1 hour'
  FROM public.external_live_accounts(person) a WHERE wanted_platform IS NULL OR a.platform=wanted_platform
  ON CONFLICT(external_streamer_id,platform) DO UPDATE SET
    account_key=EXCLUDED.account_key,
    current_stream_id=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.current_stream_id END,
    broadcast_id=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.broadcast_id END,
    archive_pending=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.archive_pending ELSE false END,
    state=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.state ELSE 'checking' END,
    checked_at=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.checked_at END,
    lease_token=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.lease_token END,
    lease_until=CASE WHEN prior.account_key=EXCLUDED.account_key THEN prior.lease_until END,
    revision=prior.revision+CASE WHEN prior.account_key=EXCLUDED.account_key THEN 0 ELSE 1 END,
    requested_at=now(), wanted_until=GREATEST(prior.wanted_until,EXCLUDED.wanted_until),
    next_check_at=CASE WHEN prior.account_key<>EXCLUDED.account_key THEN now()
      ELSE LEAST(prior.next_check_at,GREATEST(now(),COALESCE(prior.checked_at,'-infinity')+interval '2 minutes')) END
  WHERE prior.account_key<>EXCLUDED.account_key OR prior.requested_at<now()-interval '2 minutes';
END $fn$;
REVOKE ALL ON FUNCTION public.request_external_live(uuid,text) FROM PUBLIC, anon, authenticated;

-- Trigger execution is the only privileged bridge for restricted correction
-- writers. It accepts no caller SQL, checks actual approved/live relationships,
-- and exposes no callable SECURITY DEFINER API.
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
    ) THEN PERFORM public.request_external_live(person); END IF;
  ELSIF TG_TABLE_NAME='stream' THEN
    IF NEW.status<>'live' OR NEW.is_hidden THEN RETURN NEW; END IF;
    FOR person IN SELECT DISTINCT sc.external_streamer_id FROM public.stream_collaborator sc
      JOIN public.channel c ON c.id=NEW.channel_id
      WHERE sc.stream_id=NEW.id AND sc.external_streamer_id IS NOT NULL AND sc.review_status<>'rejected'
        AND c.is_active AND c.review_status='approved'
    LOOP PERFORM public.request_external_live(person); END LOOP;
  ELSIF TG_TABLE_NAME='external_streamer' THEN
    IF EXISTS(SELECT 1 FROM public.external_streamer_live_state WHERE external_streamer_id=NEW.id)
      OR EXISTS(SELECT 1 FROM public.stream_collaborator sc JOIN public.stream s ON s.id=sc.stream_id
        WHERE sc.external_streamer_id=NEW.id AND s.status='live' AND NOT s.is_hidden)
    THEN PERFORM public.request_external_live(NEW.id); END IF;
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_signal() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS external_live_collaborator_signal ON public.stream_collaborator;
CREATE TRIGGER external_live_collaborator_signal AFTER INSERT OR UPDATE OF external_streamer_id,review_status
  ON public.stream_collaborator FOR EACH ROW EXECUTE FUNCTION public.external_live_signal();
DROP TRIGGER IF EXISTS external_live_host_signal ON public.stream;
CREATE TRIGGER external_live_host_signal AFTER INSERT OR UPDATE OF status ON public.stream
  FOR EACH ROW EXECUTE FUNCTION public.external_live_signal();
DROP TRIGGER IF EXISTS external_live_identity_signal ON public.external_streamer;
CREATE TRIGGER external_live_identity_signal AFTER UPDATE OF review_status,platform,platform_channel_id,platform_handle,
  secondary_platform,secondary_channel_id,secondary_handle ON public.external_streamer
  FOR EACH ROW EXECUTE FUNCTION public.external_live_signal();

-- Old Cursor/Grok/watch-status writes still feed the SAME current state.
-- A late response for an older broadcast cannot replace a newer start; a
-- same-broadcast archive-key transition can replace the ephemeral Twitch ID.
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
      next_check_at=now()+interval '20 minutes'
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
DROP TRIGGER IF EXISTS external_live_broadcast_observation ON public.external_stream;
CREATE TRIGGER external_live_broadcast_observation AFTER INSERT OR UPDATE OF status,last_polled_at
  ON public.external_stream FOR EACH ROW EXECUTE FUNCTION public.external_live_observation();
COMMIT;
