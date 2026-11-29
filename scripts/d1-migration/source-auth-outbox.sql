-- UNAPPLIED operator artifact. Not an automatic migration.
-- Attest actual auth.users trigger privileges and actual deletion role first.
-- This role name is an explicit installation precondition, not observed catalog evidence.
DO $$ BEGIN
 IF current_setting('d1_auth_bridge.install_attestation',true) IS DISTINCT FROM 'auth-users-delete-trigger-role-verified'
 THEN RAISE EXCEPTION 'Auth trigger/role installation attestation required'; END IF;
 IF current_setting('d1_auth_bridge.source_id',true) IS NULL OR current_setting('d1_auth_bridge.namespace',true) IS NULL OR current_setting('d1_auth_bridge.namespace',true) !~ '^[A-Za-z0-9_-]{1,100}$' THEN RAISE EXCEPTION 'Auth source configuration required before installation'; END IF;
 PERFORM current_setting('d1_auth_bridge.source_id')::uuid;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='supabase_auth_admin') THEN RAISE EXCEPTION 'Attested Auth role missing'; END IF;
END $$;
BEGIN;
CREATE ROLE d1_auth_bridge_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE ROLE d1_auth_bridge_delivery NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE SCHEMA d1_auth_bridge AUTHORIZATION d1_auth_bridge_owner;
REVOKE ALL ON SCHEMA d1_auth_bridge FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE d1_auth_bridge.control(
 id integer PRIMARY KEY CHECK(id=1), source_id uuid NOT NULL, namespace text NOT NULL CHECK(namespace ~ '^[A-Za-z0-9_-]{1,100}$'),
 enabled boolean NOT NULL DEFAULT false, retained integer NOT NULL DEFAULT 0 CHECK(retained BETWEEN 0 AND 100000),
 last_poll timestamptz, poll_day date, polls integer NOT NULL DEFAULT 0 CHECK(polls BETWEEN 0 AND 96), last_claim uuid
);
INSERT INTO d1_auth_bridge.control(id,source_id,namespace) VALUES(1,current_setting('d1_auth_bridge.source_id')::uuid,current_setting('d1_auth_bridge.namespace'));
CREATE TABLE d1_auth_bridge.event(
 event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), auth_id uuid NOT NULL UNIQUE,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), claim_id uuid,
 acknowledged_at timestamptz, proof jsonb,
 CHECK((acknowledged_at IS NULL)=(proof IS NULL))
);
CREATE INDEX d1_auth_pending ON d1_auth_bridge.event(created_at,event_id) WHERE acknowledged_at IS NULL AND claim_id IS NULL;
CREATE INDEX d1_auth_claim ON d1_auth_bridge.event(claim_id) WHERE claim_id IS NOT NULL;
CREATE INDEX d1_auth_unacked_claim ON d1_auth_bridge.event(claim_id) WHERE claim_id IS NOT NULL AND acknowledged_at IS NULL;
ALTER TABLE d1_auth_bridge.control OWNER TO d1_auth_bridge_owner;
ALTER TABLE d1_auth_bridge.event OWNER TO d1_auth_bridge_owner;
ALTER TABLE d1_auth_bridge.control ENABLE ROW LEVEL SECURITY;
ALTER TABLE d1_auth_bridge.event ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA d1_auth_bridge FROM PUBLIC,anon,authenticated,service_role;
-- Invoker trigger: only the attested Auth delete role may append, and charge the
-- finite retention counter. Exhaustion rolls back the original hard delete.
GRANT USAGE ON SCHEMA d1_auth_bridge TO supabase_auth_admin;
GRANT SELECT(id,retained),UPDATE(retained) ON d1_auth_bridge.control TO supabase_auth_admin;
GRANT INSERT(event_id,auth_id,created_at) ON d1_auth_bridge.event TO supabase_auth_admin;
CREATE POLICY auth_capture_control ON d1_auth_bridge.control FOR SELECT TO supabase_auth_admin USING(id=1);
CREATE POLICY auth_capture_charge ON d1_auth_bridge.control FOR UPDATE TO supabase_auth_admin USING(id=1) WITH CHECK(id=1);
CREATE POLICY auth_capture_event ON d1_auth_bridge.event FOR INSERT TO supabase_auth_admin WITH CHECK(claim_id IS NULL AND proof IS NULL AND acknowledged_at IS NULL);
CREATE FUNCTION d1_auth_bridge.capture_delete() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 UPDATE d1_auth_bridge.control SET retained=retained+1 WHERE id=1 AND retained<100000;
 IF NOT FOUND THEN RAISE EXCEPTION 'Auth deletion retention capacity unavailable'; END IF;
 INSERT INTO d1_auth_bridge.event(event_id,auth_id,created_at) VALUES(pg_catalog.gen_random_uuid(),OLD.id,pg_catalog.clock_timestamp());
 RETURN OLD;
END $$;
CREATE TRIGGER d1_auth_capture_hard_delete AFTER DELETE ON auth.users FOR EACH ROW EXECUTE FUNCTION d1_auth_bridge.capture_delete();
CREATE FUNCTION d1_auth_bridge.inspect_claim(p_source uuid,p_namespace text,p_claim uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c d1_auth_bridge.control; e jsonb;
BEGIN
 SELECT * INTO c FROM d1_auth_bridge.control WHERE id=1 FOR UPDATE;
 IF c.source_id IS DISTINCT FROM p_source OR c.namespace IS DISTINCT FROM p_namespace THEN RAISE EXCEPTION 'Auth source binding mismatch'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('eventId',event_id,'authId',auth_id,'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY created_at,event_id),'[]'::jsonb) INTO e FROM (SELECT * FROM d1_auth_bridge.event WHERE claim_id=p_claim ORDER BY created_at,event_id LIMIT 6) s;
 IF jsonb_array_length(e)>5 THEN RAISE EXCEPTION 'Auth claim bound exceeded'; END IF;
 IF e='[]'::jsonb AND c.last_claim IS DISTINCT FROM p_claim THEN RETURN jsonb_build_object('sourceId',p_source,'namespace',p_namespace,'claimId',p_claim,'status','absent','events',e); END IF;
 RETURN jsonb_build_object('sourceId',p_source,'namespace',p_namespace,'claimId',p_claim,'status',CASE WHEN e='[]'::jsonb THEN 'empty' ELSE 'claimed' END,'events',e);
END $$;
CREATE FUNCTION d1_auth_bridge.claim(p_source uuid,p_namespace text,p_claim uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c d1_auth_bridge.control; pending uuid; now_at timestamptz:=clock_timestamp(); today date:=(clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
 SELECT * INTO c FROM d1_auth_bridge.control WHERE id=1 FOR UPDATE;
 IF c.source_id IS DISTINCT FROM p_source OR c.namespace IS DISTINCT FROM p_namespace OR NOT c.enabled THEN RAISE EXCEPTION 'Auth source binding disabled or mismatch'; END IF;
 SELECT claim_id INTO pending FROM d1_auth_bridge.event WHERE acknowledged_at IS NULL AND claim_id IS NOT NULL LIMIT 1;
 IF pending IS NOT NULL THEN RETURN jsonb_build_object('sourceId',p_source,'namespace',p_namespace,'claimId',pending,'status','blocked','events','[]'::jsonb); END IF;
 IF c.last_claim=p_claim OR EXISTS(SELECT 1 FROM d1_auth_bridge.event WHERE claim_id=p_claim) THEN RAISE EXCEPTION 'Auth claim reuse requires inspect'; END IF;
 IF c.last_poll>now_at OR c.last_poll>now_at-interval '900 seconds' OR (c.poll_day=today AND c.polls>=96) THEN RETURN jsonb_build_object('sourceId',p_source,'namespace',p_namespace,'claimId',p_claim,'status','deferred','events','[]'::jsonb); END IF;
 UPDATE d1_auth_bridge.control SET last_poll=now_at,poll_day=today,polls=CASE WHEN poll_day=today THEN polls+1 ELSE 1 END,last_claim=p_claim WHERE id=1;
 UPDATE d1_auth_bridge.event SET claim_id=p_claim WHERE event_id IN (SELECT event_id FROM d1_auth_bridge.event WHERE acknowledged_at IS NULL AND claim_id IS NULL ORDER BY created_at,event_id LIMIT 5 FOR UPDATE);
 RETURN d1_auth_bridge.inspect_claim(p_source,p_namespace,p_claim);
END $$;
CREATE FUNCTION d1_auth_bridge.ack(p_source uuid,p_namespace text,p_claim uuid,p_proofs jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE p jsonb; e d1_auth_bridge.event; c d1_auth_bridge.control;
BEGIN
 SELECT * INTO c FROM d1_auth_bridge.control WHERE id=1 FOR UPDATE;
 IF c.source_id IS DISTINCT FROM p_source OR c.namespace IS DISTINCT FROM p_namespace THEN RAISE EXCEPTION 'Auth source binding mismatch'; END IF;
 IF jsonb_typeof(p_proofs) IS DISTINCT FROM 'array' OR jsonb_array_length(p_proofs)>5 OR octet_length(p_proofs::text)>4096 THEN RAISE EXCEPTION 'Auth proof bound'; END IF;
 FOR p IN SELECT value FROM jsonb_array_elements(p_proofs) LOOP
  IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR (SELECT count(*) FROM jsonb_object_keys(p))<>7 OR NOT p ?& ARRAY['sourceId','namespace','generation','eventId','authId','createdAt','barrierOperationId'] OR p->>'sourceId' IS DISTINCT FROM p_source::text OR p->>'namespace' IS DISTINCT FROM p_namespace OR (p->>'generation')::uuid IS NULL OR (p->>'barrierOperationId')::uuid IS NULL THEN RAISE EXCEPTION 'Auth proof shape/binding mismatch'; END IF;
  SELECT * INTO e FROM d1_auth_bridge.event WHERE event_id=(p->>'eventId')::uuid AND claim_id=p_claim FOR UPDATE;
  IF e.event_id IS NULL OR e.auth_id::text IS DISTINCT FROM p->>'authId' OR to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') IS DISTINCT FROM p->>'createdAt' OR (e.proof IS NOT NULL AND e.proof IS DISTINCT FROM p) THEN RAISE EXCEPTION 'Auth proof does not match exact claim/event'; END IF;
  UPDATE d1_auth_bridge.event SET proof=p,acknowledged_at=coalesce(acknowledged_at,clock_timestamp()) WHERE event_id=e.event_id;
 END LOOP;
 RETURN jsonb_build_object('sourceId',p_source,'namespace',p_namespace,'claimId',p_claim,'acknowledged',jsonb_array_length(p_proofs));
END $$;
ALTER FUNCTION d1_auth_bridge.capture_delete() OWNER TO d1_auth_bridge_owner;
ALTER FUNCTION d1_auth_bridge.inspect_claim(uuid,text,uuid) OWNER TO d1_auth_bridge_owner;
ALTER FUNCTION d1_auth_bridge.claim(uuid,text,uuid) OWNER TO d1_auth_bridge_owner;
ALTER FUNCTION d1_auth_bridge.ack(uuid,text,uuid,jsonb) OWNER TO d1_auth_bridge_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA d1_auth_bridge FROM PUBLIC,anon,authenticated,service_role,supabase_auth_admin;
GRANT EXECUTE ON FUNCTION d1_auth_bridge.capture_delete() TO supabase_auth_admin;
GRANT USAGE ON SCHEMA d1_auth_bridge TO d1_auth_bridge_delivery;
GRANT EXECUTE ON FUNCTION d1_auth_bridge.inspect_claim(uuid,text,uuid),d1_auth_bridge.claim(uuid,text,uuid),d1_auth_bridge.ack(uuid,text,uuid,jsonb) TO d1_auth_bridge_delivery;
COMMIT;
-- Set source_id/namespace GUCs before this artifact; the disabled control row
-- and trigger are installed in the same transaction. Never rotate source_id.
-- enabled remains false until target seed/restore and lag/headroom gates pass.
-- Grant delivery group only to a dedicated authenticated login (never web roles).
