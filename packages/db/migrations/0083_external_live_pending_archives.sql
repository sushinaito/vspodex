-- Preserve bounded Twitch archive recovery independently of the live pointer.
-- Private state only; no grants, new schedule, or larger provider budget.
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='8s';
ALTER TABLE public.external_streamer_live_state
  ADD COLUMN IF NOT EXISTS pending_archives jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.external_streamer_live_state
  DROP CONSTRAINT IF EXISTS external_live_pending_archives_bound;
ALTER TABLE public.external_streamer_live_state ADD CONSTRAINT external_live_pending_archives_bound
  CHECK (jsonb_typeof(pending_archives)='array' AND jsonb_array_length(pending_archives)<=5
    AND octet_length(pending_archives::text)<=1024);

-- Reviewer writes can move the live pointer before the resolver runs. Capture
-- the old, verified broadcast at that same row-lock boundary as well.
CREATE OR REPLACE FUNCTION public.external_live_preserve_archive()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE changed_broadcast boolean; prior_start timestamptz; next_start timestamptz;
BEGIN
  IF NEW.account_key<>OLD.account_key THEN NEW.pending_archives:='[]'; RETURN NEW; END IF;
  IF NEW.platform<>'twitch' OR NOT EXISTS(SELECT 1 FROM public.external_live_control WHERE enabled)
    THEN RETURN NEW; END IF;
  -- Expiry remains terminal even if a budget-denied/unavailable update prunes
  -- the JSON before the next successful offline observation.
  IF NEW.current_stream_id IS NOT DISTINCT FROM OLD.current_stream_id
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(OLD.pending_archives) w
      WHERE w->>'broadcastId'=OLD.broadcast_id AND (w->>'expiresAt')::timestamptz<=now())
  THEN NEW.archive_pending:=false; END IF;
  changed_broadcast:=false;
  IF NEW.current_stream_id IS DISTINCT FROM OLD.current_stream_id THEN
    SELECT actual_start_at INTO prior_start FROM public.external_stream WHERE id=OLD.current_stream_id;
    SELECT actual_start_at INTO next_start FROM public.external_stream WHERE id=NEW.current_stream_id;
    changed_broadcast:=next_start IS DISTINCT FROM prior_start;
  END IF;
  IF OLD.archive_pending AND NEW.archive_pending AND OLD.current_stream_id IS NOT NULL AND OLD.broadcast_id ~ '^[0-9]+$'
    AND (changed_broadcast OR (OLD.state='live' AND NEW.state='offline'))
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.pending_archives) w WHERE w->>'broadcastId'=OLD.broadcast_id)
  THEN
    NEW.pending_archives:=NEW.pending_archives || jsonb_build_array(jsonb_build_object(
      'streamId',OLD.current_stream_id,'broadcastId',OLD.broadcast_id,'expiresAt',now()+interval '36 hours'));
  END IF;
  -- A legacy observation has no broadcast-id column. Do not assign the prior
  -- broadcast's ID to a newly observed start; the resolver will establish it.
  IF changed_broadcast AND NEW.broadcast_id IS NOT DISTINCT FROM OLD.broadcast_id THEN
    NEW.broadcast_id:=NULL;
  END IF;
  SELECT COALESCE(jsonb_agg(w ORDER BY ord),'[]'::jsonb) INTO NEW.pending_archives FROM (
    SELECT w,ord FROM jsonb_array_elements(NEW.pending_archives) WITH ORDINALITY AS work(w,ord)
    WHERE (w->>'expiresAt')::timestamptz>now() ORDER BY ord DESC LIMIT 5
  ) recent;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.external_live_preserve_archive() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS external_live_preserve_archive ON public.external_streamer_live_state;
CREATE TRIGGER external_live_preserve_archive BEFORE UPDATE OF current_stream_id,account_key,state,pending_archives
  ON public.external_streamer_live_state FOR EACH ROW EXECUTE FUNCTION public.external_live_preserve_archive();
COMMIT;
