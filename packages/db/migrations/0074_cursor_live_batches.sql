-- Opt-in Cursor go-live batching. No existing trigger, endpoint or login is
-- changed. Apply by hand before enabling the worker/activation kit.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE SCHEMA IF NOT EXISTS cursor_review;
REVOKE ALL ON SCHEMA cursor_review FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS cursor_review.config (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  mode text NOT NULL DEFAULT 'disabled' CHECK (mode IN ('disabled','shadow','active')),
  url text,
  api_key text,
  daily_limit integer NOT NULL DEFAULT 24 CHECK (daily_limit BETWEEN 1 AND 24),
  budget_day date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
  dispatched integer NOT NULL DEFAULT 0 CHECK (dispatched BETWEEN 0 AND 24),
  CHECK (mode <> 'active' OR (url IS NOT NULL AND api_key IS NOT NULL
    AND url LIKE 'https://api.cursor.com/%' AND length(api_key) > 10))
);
INSERT INTO cursor_review.config(id) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS cursor_review.groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_key text NOT NULL,
  anchor_at timestamptz NOT NULL,
  stream_ids uuid[] NOT NULL CHECK (cardinality(stream_ids) BETWEEN 1 AND 64),
  live_ids uuid[] NOT NULL DEFAULT '{}',
  covered_ids uuid[] NOT NULL DEFAULT '{}',
  ready_at timestamptz NOT NULL DEFAULT now() + interval '90 seconds',
  created_at timestamptz NOT NULL DEFAULT now(),
  runs integer NOT NULL DEFAULT 0 CHECK (runs BETWEEN 0 AND 2),
  blocked text,
  CHECK (live_ids <@ stream_ids AND covered_ids <@ live_ids)
);
CREATE INDEX IF NOT EXISTS cursor_review_group_key_idx ON cursor_review.groups(group_key, anchor_at);
CREATE INDEX IF NOT EXISTS cursor_review_group_stream_idx ON cursor_review.groups USING gin(stream_ids);
CREATE INDEX IF NOT EXISTS cursor_review_group_pending_idx ON cursor_review.groups(ready_at)
  WHERE blocked IS NULL AND NOT live_ids <@ covered_ids;

CREATE TABLE IF NOT EXISTS cursor_review.batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES cursor_review.groups(id) ON DELETE CASCADE,
  stream_ids uuid[] NOT NULL CHECK (cardinality(stream_ids) BETWEEN 1 AND 64),
  live_ids uuid[] NOT NULL CHECK (cardinality(live_ids) BETWEEN 1 AND 64 AND live_ids <@ stream_ids),
  state text NOT NULL DEFAULT 'dispatched' CHECK (state IN ('dispatched','running','completed','failed')),
  owner_id uuid,
  request_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  finished_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS cursor_review_one_active_group_idx ON cursor_review.batches(group_id)
  WHERE state IN ('dispatched','running');

ALTER TABLE cursor_review.config ENABLE ROW LEVEL SECURITY;
ALTER TABLE cursor_review.groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE cursor_review.batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA cursor_review FROM PUBLIC, anon, authenticated, service_role;

-- A separate restricted identity is mandatory for the batch prompt. NOLOGIN
-- until an operator provisions its separate automation environment. Existing
-- Cursor sweeps retain their identity and existing behavior.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cursor_batch_reviewer') THEN
    CREATE ROLE cursor_batch_reviewer NOLOGIN BYPASSRLS;
  END IF;
END $$;
-- Explicit grants, not membership: SET ROLE must not escape the write guard.
GRANT USAGE ON SCHEMA public TO cursor_batch_reviewer;
GRANT SELECT ON public.stream,public.channel,public.channel_platform_link,
  public.stream_classification,public.stream_collaborator,public.stream_event,
  public.stream_event_stream,public.external_streamer,public.external_stream TO cursor_batch_reviewer;
GRANT UPDATE (stream_type,game_canonical,resolved_topic_slug,raw_json)
  ON public.stream_classification TO cursor_batch_reviewer;
GRANT UPDATE (review_status,matched_channel_id,external_streamer_id)
  ON public.stream_collaborator TO cursor_batch_reviewer;
GRANT INSERT (stream_id,raw_name,matched_channel_id,external_streamer_id,confidence,review_status,source)
  ON public.stream_collaborator TO cursor_batch_reviewer;
GRANT INSERT,UPDATE ON public.external_streamer,public.external_stream TO cursor_batch_reviewer;
GRANT INSERT (id,slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at)
  ON public.stream_event TO cursor_batch_reviewer;
GRANT INSERT,UPDATE,DELETE ON public.stream_event_stream TO cursor_batch_reviewer;
GRANT EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb) TO cursor_batch_reviewer;
GRANT USAGE ON SCHEMA cursor_review TO cursor_batch_reviewer;
REVOKE ALL ON ALL TABLES IN SCHEMA cursor_review FROM cursor_batch_reviewer;

-- No HTTP in the stream transaction. Only known same-event POVs within ten
-- minutes of the immutable occurrence anchor qualify. Historic memberships,
-- cancelled/ended broadcasts and unrelated simultaneous streams do not join.
CREATE OR REPLACE FUNCTION cursor_review.enqueue_stream()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, cursor_review
AS $$
DECLARE
  g cursor_review.groups%ROWTYPE;
  k text;
  anchor timestamptz;
  expected uuid[];
  observed uuid[];
BEGIN
  IF coalesce((SELECT mode FROM cursor_review.config WHERE id),'disabled') = 'disabled' THEN RETURN NULL; END IF;
  SELECT coalesce(NEW.scheduled_start_at, NEW.actual_start_at, now()) INTO anchor;
  IF anchor NOT BETWEEN now()-interval '6 hours' AND now()+interval '6 hours' THEN
    anchor := coalesce(NEW.actual_start_at, now());
  END IF;
  SELECT 'event:' || event_id::text INTO k FROM public.stream_event_stream WHERE stream_id=NEW.id;
  k := coalesce(k, 'stream:' || NEW.id::text);
  -- Membership is remembered before research can split/move the event.
  SELECT * INTO g FROM cursor_review.groups WHERE stream_ids @> ARRAY[NEW.id]
    ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN k := g.group_key; END IF;
  -- Serialize the small capture operation, including events whose membership
  -- changes during a start burst. This also makes the array ownership check
  -- below atomic across different event keys, without holding stream locks.
  PERFORM pg_advisory_xact_lock(hashtextextended('cursor-review:capture', 0));
  SELECT * INTO g FROM cursor_review.groups
    WHERE stream_ids @> ARRAY[NEW.id] OR (group_key=k AND anchor_at BETWEEN anchor-interval '10 minutes' AND anchor+interval '10 minutes')
    ORDER BY (stream_ids @> ARRAY[NEW.id]) DESC, created_at LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF NEW.id = ANY(g.live_ids) THEN RETURN NULL; END IF;
    IF NOT NEW.id = ANY(g.stream_ids) THEN
      IF cardinality(g.stream_ids)=64 THEN
        -- Preserve overflow for inspection without blocking stream ingestion
        -- or spawning a competing owner for the same event.
        INSERT INTO cursor_review.groups(group_key,anchor_at,stream_ids,live_ids,blocked)
          VALUES(k,anchor,ARRAY[NEW.id],ARRAY[NEW.id],'group_limit');
        RETURN NULL;
      END IF;
      g.stream_ids := array_append(g.stream_ids,NEW.id);
    END IF;
    UPDATE cursor_review.groups SET stream_ids=g.stream_ids,
      live_ids=array_append(g.live_ids,NEW.id),
      ready_at=CASE WHEN g.live_ids <@ g.covered_ids THEN now()+interval '90 seconds' ELSE ready_at END
      WHERE id=g.id;
    RETURN NULL;
  END IF;

  SELECT array_agg(id ORDER BY id) INTO expected FROM (
    SELECT NEW.id AS id
    UNION
    SELECT s.id FROM public.stream_event_stream ses JOIN public.stream s ON s.id=ses.stream_id
      WHERE 'event:' || ses.event_id::text=k AND NOT s.is_hidden AND s.status IN ('live','scheduled')
        AND s.actual_end_at IS NULL
        AND coalesce(s.scheduled_start_at,s.actual_start_at) BETWEEN anchor-interval '10 minutes' AND anchor+interval '10 minutes'
        AND NOT EXISTS (SELECT 1 FROM cursor_review.groups owned WHERE owned.stream_ids @> ARRAY[s.id])
    LIMIT 65
  ) candidates;
  IF cardinality(expected)>64 THEN
    INSERT INTO cursor_review.groups(group_key,anchor_at,stream_ids,live_ids,blocked)
      VALUES(k,anchor,ARRAY[NEW.id],ARRAY[NEW.id],'group_limit');
    RETURN NULL;
  END IF;
  SELECT array_agg(id ORDER BY id) INTO observed FROM public.stream
    WHERE id=ANY(expected) AND status='live' AND NOT is_hidden;
  INSERT INTO cursor_review.groups(group_key,anchor_at,stream_ids,live_ids)
    VALUES(k,anchor,expected,coalesce(observed,ARRAY[NEW.id]));
  RETURN NULL;
END $$;

-- Disabled on first install. A migration reapply must not toggle an installed
-- mode. Activation/rollback switch capture and legacy triggers atomically.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stream'::regclass AND tgname='cursor_review_live_insert') THEN
    CREATE TRIGGER cursor_review_live_insert AFTER INSERT ON public.stream FOR EACH ROW
      WHEN (NEW.is_hidden=false AND NEW.status='live') EXECUTE FUNCTION cursor_review.enqueue_stream();
    ALTER TABLE public.stream DISABLE TRIGGER cursor_review_live_insert;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stream'::regclass AND tgname='cursor_review_live_update') THEN
    CREATE TRIGGER cursor_review_live_update AFTER UPDATE OF status ON public.stream FOR EACH ROW
      WHEN (NEW.is_hidden=false AND NEW.status='live' AND OLD.status IS DISTINCT FROM NEW.status)
      EXECUTE FUNCTION cursor_review.enqueue_stream();
    ALTER TABLE public.stream DISABLE TRIGGER cursor_review_live_update;
  END IF;
END $$;

-- One call per worker tick, fixed maximum four sends. pg_net queues the POST
-- after commit; its response is NOT a completed review. Persist the batch
-- before dispatch, never auto-retry an uncertain delivery or expired owner.
CREATE OR REPLACE FUNCTION cursor_review.dispatch_ready()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, cursor_review
SET lock_timeout = '1s'
AS $$
DECLARE
  cfg cursor_review.config%ROWTYPE;
  g cursor_review.groups%ROWTYPE;
  b cursor_review.batches%ROWTYPE;
  sent integer := 0;
  expired integer := 0;
  today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('cursor-review:dispatch',0)) THEN
    RETURN jsonb_build_object('sent',0,'expired',0);
  END IF;
  SELECT * INTO cfg FROM cursor_review.config WHERE id;
  IF cfg.mode IS DISTINCT FROM 'active' THEN RETURN jsonb_build_object('sent',0,'expired',0); END IF;
  FOR b IN SELECT * FROM cursor_review.batches WHERE state IN ('dispatched','running') AND lease_until <= now()
    ORDER BY lease_until LIMIT 4 FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE cursor_review.batches SET state='failed',finished_at=now() WHERE id=b.id;
    UPDATE cursor_review.groups SET blocked='lease_expired' WHERE id=b.group_id;
    expired := expired+1;
  END LOOP;
  IF cfg.budget_day<>today THEN
    UPDATE cursor_review.config SET budget_day=today,dispatched=0 WHERE id;
    cfg.dispatched := 0;
  END IF;
  FOR g IN SELECT * FROM cursor_review.groups q
    WHERE q.blocked IS NULL AND NOT q.live_ids <@ q.covered_ids
      AND q.created_at>now()-interval '24 hours'
      AND EXISTS (SELECT 1 FROM public.stream s WHERE s.id=ANY(q.live_ids) AND s.status='live' AND NOT s.is_hidden)
      AND NOT EXISTS (SELECT 1 FROM cursor_review.batches r WHERE r.group_id=q.id AND r.state IN ('dispatched','running'))
      AND (q.ready_at <= now() OR NOT EXISTS (
        SELECT 1 FROM public.stream s WHERE s.id=ANY(q.stream_ids) AND s.status='scheduled' AND NOT s.is_hidden
      ))
    ORDER BY q.ready_at LIMIT 4 FOR UPDATE SKIP LOCKED
  LOOP
    IF g.runs>=2 THEN
      UPDATE cursor_review.groups SET blocked='followup_limit' WHERE id=g.id;
      CONTINUE;
    END IF;
    EXIT WHEN cfg.dispatched+sent>=cfg.daily_limit;
    INSERT INTO cursor_review.batches(group_id,stream_ids,live_ids) VALUES(g.id,g.stream_ids,g.live_ids) RETURNING * INTO b;
    UPDATE cursor_review.batches SET request_id=net.http_post(
      url := cfg.url,
      headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' || cfg.api_key),
      body := jsonb_build_object('protocol','tsukimi-cursor-batch/v1','batch_id',b.id,'stream_ids',b.stream_ids),
      timeout_milliseconds := 5000
    ) WHERE id=b.id;
    UPDATE cursor_review.groups SET runs=runs+1 WHERE id=g.id;
    sent := sent+1;
  END LOOP;
  IF sent>0 THEN UPDATE cursor_review.config SET dispatched=dispatched+sent WHERE id; END IF;
  -- Seven-day diagnostic retention, including deferred/failed work. Never
  -- delete an active lease. Scheduled sweeps own older review debt.
  DELETE FROM cursor_review.groups WHERE id IN (
    SELECT q.id FROM cursor_review.groups q WHERE created_at<now()-interval '7 days'
      AND NOT EXISTS (
        SELECT 1 FROM cursor_review.batches r WHERE r.group_id=q.id AND r.state IN ('dispatched','running'))
      ORDER BY created_at LIMIT 32
  );
  RETURN jsonb_build_object('sent',sent,'expired',expired);
END $$;

CREATE OR REPLACE FUNCTION cursor_review.claim_batch(batch_id uuid, owner_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, cursor_review
AS $$
DECLARE b cursor_review.batches%ROWTYPE;
BEGIN
  IF owner_id IS NULL THEN RAISE EXCEPTION 'Owner UUID required' USING ERRCODE='22023'; END IF;
  UPDATE cursor_review.batches q SET owner_id=claim_batch.owner_id,state='running'
    WHERE q.id=batch_id AND q.state='dispatched' AND q.lease_until>clock_timestamp()
    RETURNING q.* INTO b;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  RETURN jsonb_build_object('status','claimed','stream_ids',b.stream_ids,'lease_until',b.lease_until);
END $$;

-- Called inside each short write transaction. The SHARE row lock fences
-- finish/expiry until COMMIT; never hold it across research or network I/O.
CREATE OR REPLACE FUNCTION cursor_review.assert_owner()
RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, cursor_review
SET lock_timeout = '1s'
AS $$
DECLARE b cursor_review.batches%ROWTYPE;
BEGIN
  SELECT * INTO b FROM cursor_review.batches
    WHERE id=nullif(current_setting('tsukimi.cursor_batch_id',true),'')::uuid
      AND owner_id=nullif(current_setting('tsukimi.cursor_owner_id',true),'')::uuid
      AND state='running' AND lease_until>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cursor batch ownership missing or expired' USING ERRCODE='55000'; END IF;
  RETURN b.stream_ids;
END $$;

CREATE OR REPLACE FUNCTION cursor_review.finish_batch(batch_id uuid, owner_id uuid, succeeded boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, cursor_review
AS $$
DECLARE b cursor_review.batches%ROWTYPE;
BEGIN
  UPDATE cursor_review.batches q SET state=CASE WHEN succeeded THEN 'completed' ELSE 'failed' END,finished_at=now()
    WHERE q.id=batch_id AND q.owner_id=finish_batch.owner_id AND q.state='running' AND q.lease_until>clock_timestamp()
    RETURNING q.* INTO b;
  IF NOT FOUND THEN RETURN false; END IF;
  IF succeeded THEN
    UPDATE cursor_review.groups SET covered_ids=b.live_ids WHERE id=b.group_id;
  ELSE
    UPDATE cursor_review.groups SET blocked='review_failed' WHERE id=b.group_id;
  END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION cursor_review.guard_write()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, cursor_review
AS $$
DECLARE ids uuid[]; target uuid;
BEGIN
  ids := cursor_review.assert_owner();
  IF TG_TABLE_NAME IN ('stream_classification','stream_collaborator','stream_event_stream') THEN
    IF TG_OP<>'INSERT' AND NOT OLD.stream_id=ANY(ids) THEN
      RAISE EXCEPTION 'Write outside Cursor batch' USING ERRCODE='42501';
    END IF;
    IF TG_OP<>'DELETE' AND NOT NEW.stream_id=ANY(ids) THEN
      RAISE EXCEPTION 'Write outside Cursor batch' USING ERRCODE='42501';
    END IF;
  ELSIF TG_TABLE_NAME='external_stream' THEN
    IF TG_OP<>'INSERT' AND (OLD.detected_via_stream_id IS NULL OR NOT OLD.detected_via_stream_id=ANY(ids)) THEN
      RAISE EXCEPTION 'Existing external stream outside Cursor batch' USING ERRCODE='42501';
    END IF;
    target := NEW.detected_via_stream_id;
    IF target IS NULL OR NOT target=ANY(ids) THEN
      RAISE EXCEPTION 'External stream outside Cursor batch' USING ERRCODE='42501';
    END IF;
  END IF;
  IF TG_TABLE_NAME='stream_collaborator' AND TG_OP='INSERT' THEN NEW.source := 'manual:grok-review'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['stream_classification','stream_collaborator','stream_event_stream','stream_event','external_streamer','external_stream'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS cursor_batch_write_guard ON public.%I',t);
    EXECUTE format('CREATE TRIGGER cursor_batch_write_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW WHEN (current_user = ''cursor_batch_reviewer'') EXECUTE FUNCTION cursor_review.guard_write()',t);
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS cursor_batch_event_requires_member ON public.stream_event;
CREATE CONSTRAINT TRIGGER cursor_batch_event_requires_member AFTER INSERT ON public.stream_event
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user='cursor_batch_reviewer')
EXECUTE FUNCTION public.review_event_requires_member();

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA cursor_review FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION cursor_review.claim_batch(uuid,uuid), cursor_review.assert_owner(),
  cursor_review.finish_batch(uuid,uuid,boolean), cursor_review.guard_write() TO cursor_batch_reviewer;
COMMIT;
