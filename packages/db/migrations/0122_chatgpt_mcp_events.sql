-- Inert encrypted MCP Events prerequisites. Hand apply only after0121.
-- No bindings, subscriptions, schedules, credentials, routes or product writes.
BEGIN;
SET LOCAL lock_timeout='3s';SET LOCAL statement_timeout='30s';
DO $migration$
DECLARE actor text; non_super_install boolean:=NOT(SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user);
BEGIN
 IF NOT EXISTS(SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='review_mcp_auth' AND p.proname='assert_authorized' AND p.proargtypes='2950 2950 25 2950 25'::oidvector)
 OR NOT EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname='grok_second_pass')
 OR NOT EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname='cursor_batch_reviewer') THEN
  RAISE NOTICE 'Optional private MCP Events prerequisites absent; no changes';RETURN;
 END IF;
 IF NOT EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname='review_mcp_events_owner') THEN
  CREATE ROLE review_mcp_events_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
 END IF;
 FOR actor IN SELECT unnest(ARRAY['review_mcp_events_owner','review_mcp_auth_owner']) LOOP
  IF NOT EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname=actor)
   OR EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname=actor AND(rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
   OR EXISTS(SELECT FROM pg_auth_members m WHERE m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=actor)
    OR(m.roleid=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=actor) AND NOT(m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres') AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option))) THEN
    RAISE EXCEPTION 'review_mcp_events_owner_unsafe' USING ERRCODE='42501';
  END IF;
 END LOOP;
 IF non_super_install THEN
  IF current_user<>'postgres' OR session_user<>'postgres' THEN RAISE EXCEPTION 'review_mcp_events_installer_denied' USING ERRCODE='42501';END IF;
  -- Separate transaction-local self-grants, removed before COMMIT. Preserve
  -- native PG17 bootstrap ADMIN-only/SETfalse/INHERITfalse membership.
  GRANT review_mcp_events_owner TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
  GRANT review_mcp_auth_owner TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
 END IF;
 CREATE SCHEMA IF NOT EXISTS review_mcp_events AUTHORIZATION review_mcp_events_owner;
 ALTER SCHEMA review_mcp_events OWNER TO review_mcp_events_owner;
 SET LOCAL ROLE review_mcp_auth_owner;
 GRANT USAGE ON SCHEMA review_mcp_auth TO review_mcp_events_owner;
 GRANT EXECUTE ON FUNCTION review_mcp_auth.assert_authorized(uuid,uuid,text,uuid,text),review_mcp_auth.authorize(uuid,uuid,text,uuid) TO review_mcp_events_owner;
 SET LOCAL ROLE review_mcp_events_owner;
 CREATE TABLE IF NOT EXISTS review_mcp_events.role_state(
  role_name text PRIMARY KEY CHECK(role_name IN('grok_second_pass','cursor_batch_reviewer')),
  budget_day date NOT NULL DEFAULT(clock_timestamp() AT TIME ZONE 'UTC')::date,
  last_clock timestamptz NOT NULL DEFAULT '-infinity',
  control_attempts integer NOT NULL DEFAULT 0 CHECK(control_attempts BETWEEN 0 AND 256),
  control_bytes integer NOT NULL DEFAULT 0 CHECK(control_bytes BETWEEN 0 AND 1048576),
  operation_attempts integer NOT NULL DEFAULT 0 CHECK(operation_attempts BETWEEN 0 AND 2048),
  verification_attempts integer NOT NULL DEFAULT 0 CHECK(verification_attempts BETWEEN 0 AND 4),
  last_verification timestamptz,
  version bigint NOT NULL DEFAULT 0 CHECK(version BETWEEN 0 AND 9007199254740991),
  subscription jsonb CHECK(subscription IS NULL OR octet_length(subscription::text)<=8192),
  pending_verification jsonb CHECK(pending_verification IS NULL OR octet_length(pending_verification::text)<=8192)
 );
 INSERT INTO review_mcp_events.role_state(role_name)VALUES('grok_second_pass'),('cursor_batch_reviewer') ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS review_mcp_events.controls(
  role_name text NOT NULL REFERENCES review_mcp_events.role_state(role_name),reservation_id uuid NOT NULL,
  budget_day date NOT NULL,created_at timestamptz NOT NULL,reserved_bytes integer NOT NULL CHECK(reserved_bytes=32768),
  completed boolean NOT NULL DEFAULT false,response_bytes integer CHECK(response_bytes BETWEEN 0 AND 32768),
  PRIMARY KEY(role_name,reservation_id)
 );
 CREATE INDEX IF NOT EXISTS review_mcp_events_control_retention ON review_mcp_events.controls(created_at);
 CREATE TABLE IF NOT EXISTS review_mcp_events.outbox(
  role_name text NOT NULL REFERENCES review_mcp_events.role_state(role_name),slot timestamptz NOT NULL,
  subscription_id text NOT NULL,version bigint NOT NULL,event_id text NOT NULL,event_wire text NOT NULL CHECK(octet_length(event_wire)<=1024),
  state text NOT NULL CHECK(state IN('reserved','dispatching','retryable','accepted','rejected','unknown','blocked')),
  attempts integer NOT NULL CHECK(attempts BETWEEN 1 AND 3),reservation_id uuid NOT NULL,
  last_attempt timestamptz NOT NULL,created_at timestamptz NOT NULL,receipt jsonb,
  PRIMARY KEY(role_name,slot)
 );
 CREATE INDEX IF NOT EXISTS review_mcp_events_outbox_retention ON review_mcp_events.outbox(created_at);
 ALTER TABLE review_mcp_events.role_state OWNER TO review_mcp_events_owner;
 ALTER TABLE review_mcp_events.controls OWNER TO review_mcp_events_owner;
 ALTER TABLE review_mcp_events.outbox OWNER TO review_mcp_events_owner;
 ALTER TABLE review_mcp_events.role_state ENABLE ROW LEVEL SECURITY;
 ALTER TABLE review_mcp_events.controls ENABLE ROW LEVEL SECURITY;
 ALTER TABLE review_mcp_events.outbox ENABLE ROW LEVEL SECURITY;

 CREATE OR REPLACE FUNCTION review_mcp_events.reservation_clock() RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $clock$ SELECT clock_timestamp() $clock$;
 ALTER FUNCTION review_mcp_events.reservation_clock() OWNER TO review_mcp_events_owner;

 CREATE OR REPLACE FUNCTION review_mcp_events.call(p_operation text,p_input jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,review_mcp_events SET lock_timeout='1s' SET statement_timeout='3s'
 AS $function$
 DECLARE
  actor text:=session_user;role_value text;
  r review_mcp_events.role_state%ROWTYPE;c review_mcp_events.controls%ROWTYPE;o review_mcp_events.outbox%ROWTYPE;
  reserved_at timestamptz;today date;now_ms bigint;
  candidate jsonb;pending jsonb;subscription_value jsonb;event_value jsonb;credentials jsonb;
  reservation uuid;slot_time timestamptz;current_slot timestamptz;expiry_ms bigint;ttl bigint;
  expected_version bigint;response_size integer;event_id_value text;revision_value text;result jsonb;required_keys text[];
 BEGIN
  IF actor NOT IN('grok_second_pass','cursor_batch_reviewer') OR NOT EXISTS(SELECT FROM pg_catalog.pg_roles WHERE rolname=actor AND rolcanlogin) THEN
   RAISE EXCEPTION 'review_mcp_events_role_denied' USING ERRCODE='42501';
  END IF;
  role_value:=CASE actor WHEN 'grok_second_pass' THEN 'scheduled' ELSE 'batch' END;
  IF p_operation IS NULL OR p_operation NOT IN('control_reserve','control_complete','authorize','begin_verification','commit_subscription','read_subscription','remove_subscription','reserve_delivery','confirm_delivery','complete_delivery') THEN
   RAISE EXCEPTION 'review_mcp_events_operation_denied' USING ERRCODE='22023';
  END IF;
  SELECT * INTO STRICT r FROM review_mcp_events.role_state WHERE role_name=actor FOR UPDATE;
  reserved_at:=review_mcp_events.reservation_clock();today:=(reserved_at AT TIME ZONE 'UTC')::date;now_ms:=floor(extract(epoch FROM reserved_at)*1000)::bigint;
  IF reserved_at<r.last_clock OR today<r.budget_day THEN
   IF p_operation='control_reserve' THEN RETURN NULL;END IF;RETURN jsonb_build_object('status','denied');
  END IF;
  IF today>r.budget_day THEN
   UPDATE review_mcp_events.role_state SET budget_day=today,control_attempts=0,control_bytes=0,operation_attempts=0,verification_attempts=0 WHERE role_name=actor;
   r.budget_day:=today;r.control_attempts:=0;r.control_bytes:=0;r.operation_attempts:=0;r.verification_attempts:=0;
  END IF;
  IF r.operation_attempts>=2048 THEN
   IF p_operation='control_reserve' THEN RETURN NULL;END IF;RETURN jsonb_build_object('status','denied');
  END IF;
  -- This charge is outside the protected inner subtransaction. Even malformed,
  -- revoked or failed business operations commit their admitted daily attempt.
  UPDATE review_mcp_events.role_state SET operation_attempts=operation_attempts+1,last_clock=reserved_at WHERE role_name=actor;
  WITH old AS(SELECT role_name,reservation_id FROM review_mcp_events.controls WHERE created_at<reserved_at-interval '7 days' ORDER BY created_at LIMIT 32 FOR UPDATE SKIP LOCKED)
  DELETE FROM review_mcp_events.controls target USING old WHERE target.role_name=old.role_name AND target.reservation_id=old.reservation_id;
  WITH old AS(SELECT role_name,slot FROM review_mcp_events.outbox WHERE created_at<reserved_at-interval '7 days' AND slot<reserved_at-interval '5 minutes' ORDER BY created_at LIMIT 32 FOR UPDATE SKIP LOCKED)
  DELETE FROM review_mcp_events.outbox target USING old WHERE target.role_name=old.role_name AND target.slot=old.slot;
  BEGIN
   IF p_input IS NULL OR jsonb_typeof(p_input)<>'object' OR octet_length(p_input::text)>12288 OR p_input->>'role' IS DISTINCT FROM role_value THEN RETURN jsonb_build_object('status','denied');END IF;
   required_keys:=CASE p_operation
    WHEN 'control_reserve' THEN ARRAY['role','kind','maximumResponseBytes','reservationId']
    WHEN 'control_complete' THEN ARRAY['role','reservationId','responseBytes']
    WHEN 'authorize' THEN ARRAY['role','identity','session']
    WHEN 'read_subscription' THEN ARRAY['role']
    WHEN 'remove_subscription' THEN ARRAY['role','id','identity']
    WHEN 'begin_verification' THEN ARRAY['role','id','identity','session','source','authorizationRevision','callbackHash','secretDigest','ttlMs','reservationId']
    WHEN 'commit_subscription' THEN ARRAY['role','id','identity','session','source','authorizationRevision','callbackHash','secretDigest','ttlMs','reservationId','expectedVersion','expiresAt','credentials']
    WHEN 'reserve_delivery' THEN ARRAY['role','id','identity','session','source','authorizationRevision','version','slot','eventWire','reservationId']
    WHEN 'confirm_delivery' THEN ARRAY['role','id','identity','session','source','authorizationRevision','version','slot','eventWire','reservationId']
    WHEN 'complete_delivery' THEN ARRAY['role','reservationId','slot','eventId','version','outcome','receipt'] END;
   IF NOT(p_input ?& required_keys) OR(SELECT count(*) FROM jsonb_object_keys(p_input))<>cardinality(required_keys)
    OR EXISTS(SELECT FROM unnest(required_keys) k WHERE k NOT IN('expectedVersion','receipt') AND p_input->k='null'::jsonb) THEN RETURN jsonb_build_object('status','denied');END IF;
   IF p_operation='control_reserve' THEN
    IF p_input->>'kind' NOT IN('metadata','event') OR p_input->>'maximumResponseBytes'<>'32768' OR r.control_attempts>=256 OR r.control_bytes>1048576-32768 THEN RETURN NULL;END IF;
    reservation:=(p_input->>'reservationId')::uuid;
    INSERT INTO review_mcp_events.controls VALUES(actor,reservation,today,reserved_at,32768,false,NULL);
    UPDATE review_mcp_events.role_state SET control_attempts=control_attempts+1,control_bytes=control_bytes+32768 WHERE role_name=actor;
    RETURN jsonb_build_object('reservationId',reservation);
   ELSIF p_operation='control_complete' THEN
    reservation:=(p_input->>'reservationId')::uuid;response_size:=(p_input->>'responseBytes')::integer;
    IF response_size NOT BETWEEN 0 AND 32768 THEN RETURN 'false'::jsonb;END IF;
    SELECT * INTO c FROM review_mcp_events.controls WHERE role_name=actor AND reservation_id=reservation FOR UPDATE;
    IF NOT FOUND OR c.completed THEN RETURN 'false'::jsonb;END IF;
    UPDATE review_mcp_events.controls SET completed=true,response_bytes=response_size WHERE role_name=actor AND reservation_id=reservation;
    IF c.budget_day=today THEN UPDATE review_mcp_events.role_state SET control_bytes=control_bytes-(c.reserved_bytes-response_size) WHERE role_name=actor;END IF;
    RETURN 'true'::jsonb;
   ELSIF p_operation='read_subscription' THEN RETURN r.subscription;
   ELSIF p_operation='authorize' THEN
    RETURN review_mcp_auth.authorize((p_input#>>'{identity,subject}')::uuid,(p_input#>>'{identity,clientId}')::uuid,p_input#>>'{identity,audience}',(p_input#>>'{session,sessionId}')::uuid);
   ELSIF p_operation='remove_subscription' THEN
    IF r.subscription IS NULL OR r.subscription->>'id' IS DISTINCT FROM p_input->>'id' OR r.subscription->'identity' IS DISTINCT FROM p_input->'identity' THEN RETURN 'false'::jsonb;END IF;
    UPDATE review_mcp_events.role_state SET subscription=NULL,pending_verification=NULL,version=version+1 WHERE role_name=actor;
    RETURN 'true'::jsonb;
   END IF;
   IF p_operation IN('begin_verification','commit_subscription','reserve_delivery','confirm_delivery') THEN
    IF p_input->>'id' !~ '^review_sub_[0-9a-f]{64}$' OR p_input->>'authorizationRevision' !~ '^[0-9a-f]{32}$'
     OR jsonb_typeof(p_input->'identity')<>'object' OR NOT(p_input->'identity' ?& ARRAY['subject','clientId','audience']) OR (SELECT count(*) FROM jsonb_object_keys(p_input->'identity'))<>3
     OR jsonb_typeof(p_input->'session')<>'object' OR NOT(p_input->'session' ?& ARRAY['subject','clientId','audience','sessionId','issuedAt','expiresAt']) OR (SELECT count(*) FROM jsonb_object_keys(p_input->'session'))<>6
     OR EXISTS(SELECT FROM jsonb_each(p_input->'identity') f WHERE jsonb_typeof(f.value)<>'string')
     OR jsonb_typeof(p_input->'source')<>'object' OR NOT(p_input->'source' ?& ARRAY['commit','runtimeManifestSha256','bootstrapSha256']) OR (SELECT count(*) FROM jsonb_object_keys(p_input->'source'))<>3
     OR EXISTS(SELECT FROM jsonb_each(p_input->'source') f WHERE jsonb_typeof(f.value)<>'string')
     OR (p_input#>>'{session,issuedAt}')::bigint<1 OR (p_input#>>'{session,expiresAt}')::bigint<=(p_input#>>'{session,issuedAt}')::bigint OR (p_input#>>'{session,expiresAt}')::bigint-(p_input#>>'{session,issuedAt}')::bigint>3600
     OR p_input#>>'{source,commit}' !~ '^[0-9a-f]{40}$' OR p_input#>>'{source,runtimeManifestSha256}' !~ '^[0-9a-f]{64}$' OR p_input#>>'{source,bootstrapSha256}' !~ '^[0-9a-f]{64}$'
     OR p_input#>>'{session,subject}' IS DISTINCT FROM p_input#>>'{identity,subject}' OR p_input#>>'{session,clientId}' IS DISTINCT FROM p_input#>>'{identity,clientId}' OR p_input#>>'{session,audience}' IS DISTINCT FROM p_input#>>'{identity,audience}' THEN RETURN jsonb_build_object('status','denied');END IF;
    candidate:=jsonb_build_object('role',role_value,'id',p_input->'id','identity',p_input->'identity','session',p_input->'session','source',p_input->'source','authorizationRevision',p_input->'authorizationRevision');
   END IF;
   IF p_operation='begin_verification' THEN
    IF r.verification_attempts>=4 OR r.last_verification>reserved_at-interval '10 minutes' THEN RETURN jsonb_build_object('status','denied','reason','limit');END IF;
    IF r.subscription IS NOT NULL AND(r.subscription->>'id' IS DISTINCT FROM p_input->>'id' OR r.subscription->'identity' IS DISTINCT FROM p_input->'identity')
     OR r.pending_verification IS NOT NULL AND(r.pending_verification->>'reservationExpires')::bigint>now_ms THEN RETURN jsonb_build_object('status','denied','reason','conflict');END IF;
    ttl:=(p_input->>'ttlMs')::bigint;IF ttl NOT BETWEEN 60000 AND 86400000 OR p_input->>'callbackHash' !~ '^[0-9a-f]{64}$' OR p_input->>'secretDigest' !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('status','denied','reason','conflict');END IF;
    PERFORM review_mcp_auth.assert_authorized((p_input#>>'{identity,subject}')::uuid,(p_input#>>'{identity,clientId}')::uuid,p_input#>>'{identity,audience}',(p_input#>>'{session,sessionId}')::uuid,p_input->>'authorizationRevision');
    IF(p_input#>>'{session,expiresAt}')::bigint*1000<=now_ms THEN RETURN jsonb_build_object('status','denied','reason','conflict');END IF;
    reservation:=(p_input->>'reservationId')::uuid;expected_version:=CASE WHEN r.subscription IS NULL THEN NULL ELSE r.version END;
    pending:=candidate||jsonb_build_object('callbackHash',p_input->'callbackHash','secretDigest',p_input->'secretDigest','ttlMs',ttl,'reservationId',reservation,'reservedAt',now_ms,'reservationExpires',now_ms+30000,'expectedVersion',expected_version,'oldGeneration',r.version);
    UPDATE review_mcp_events.role_state SET verification_attempts=verification_attempts+1,last_verification=reserved_at,pending_verification=pending WHERE role_name=actor;
    RETURN jsonb_build_object('status','reserved','reservationId',reservation,'reservedAt',now_ms,'expectedVersion',expected_version);
   ELSIF p_operation='commit_subscription' THEN
    pending:=r.pending_verification;credentials:=p_input->'credentials';expiry_ms:=(p_input->>'expiresAt')::bigint;
    IF pending IS NULL OR pending->>'reservationId' IS DISTINCT FROM p_input->>'reservationId' OR pending->'expectedVersion' IS DISTINCT FROM p_input->'expectedVersion'
     OR (pending->>'oldGeneration')::bigint<>r.version OR now_ms>=(pending->>'reservationExpires')::bigint
     OR (pending->>'ttlMs')::bigint<>(p_input->>'ttlMs')::bigint OR expiry_ms<>(pending->>'reservedAt')::bigint+(pending->>'ttlMs')::bigint
     OR candidate IS DISTINCT FROM(pending-'callbackHash'-'secretDigest'-'ttlMs'-'reservationId'-'reservedAt'-'reservationExpires'-'expectedVersion'-'oldGeneration')
     OR pending->'callbackHash' IS DISTINCT FROM p_input->'callbackHash' OR pending->'secretDigest' IS DISTINCT FROM p_input->'secretDigest'
     OR jsonb_typeof(credentials)<>'object' OR (SELECT count(*) FROM jsonb_object_keys(credentials))<>4
     OR NOT(credentials ?& ARRAY['key_id','ciphertext','nonce','tag']) OR EXISTS(SELECT FROM jsonb_each(credentials) f WHERE jsonb_typeof(f.value)<>'string')
     OR octet_length(decode(credentials->>'nonce','base64'))<>12 OR octet_length(decode(credentials->>'tag','base64'))<>16 OR octet_length(decode(credentials->>'ciphertext','base64')) NOT BETWEEN 1 AND 4096
     OR credentials->>'key_id' !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$' OR length(credentials->>'ciphertext') NOT BETWEEN 1 AND 5464
     OR length(credentials->>'nonce')<>16 OR length(credentials->>'tag')<>24 THEN RETURN jsonb_build_object('status','denied');END IF;
    PERFORM review_mcp_auth.assert_authorized((p_input#>>'{identity,subject}')::uuid,(p_input#>>'{identity,clientId}')::uuid,p_input#>>'{identity,audience}',(p_input#>>'{session,sessionId}')::uuid,p_input->>'authorizationRevision');
    -- The authoritative issuer locks are now held. Sample again immediately
    -- before CAS so a fixed30s/JWT deadline cannot expire while acquiring them.
    reserved_at:=review_mcp_events.reservation_clock();now_ms:=floor(extract(epoch FROM reserved_at)*1000)::bigint;
    IF reserved_at<r.last_clock THEN RETURN jsonb_build_object('status','denied');END IF;
    UPDATE review_mcp_events.role_state SET last_clock=greatest(last_clock,reserved_at) WHERE role_name=actor;
    IF now_ms>=(pending->>'reservationExpires')::bigint OR(p_input#>>'{session,expiresAt}')::bigint*1000<=now_ms THEN RETURN jsonb_build_object('status','denied');END IF;
    subscription_value:=candidate||jsonb_build_object('version',r.version+1,'issuedAt',(pending->>'reservedAt')::bigint,'expiresAt',expiry_ms,'credentials',credentials);
    UPDATE review_mcp_events.role_state SET subscription=subscription_value,version=version+1,pending_verification=NULL WHERE role_name=actor;
    RETURN jsonb_build_object('status','committed','subscription',subscription_value);
   ELSIF p_operation IN('reserve_delivery','confirm_delivery') THEN
    IF r.subscription IS NULL OR (r.subscription->>'expiresAt')::bigint<=now_ms OR r.version<>(p_input->>'version')::bigint
     OR candidate IS DISTINCT FROM(r.subscription-'version'-'issuedAt'-'expiresAt'-'credentials') THEN
     IF p_operation='confirm_delivery' THEN RETURN 'false'::jsonb;END IF;RETURN jsonb_build_object('status','denied');END IF;
    slot_time:=(p_input->>'slot')::timestamptz;
    current_slot:=CASE WHEN role_value='batch' THEN (date_trunc('hour',reserved_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')+(CASE WHEN extract(minute FROM (reserved_at AT TIME ZONE 'UTC'))>=30 THEN interval '30 minutes' ELSE interval '0' END) ELSE (date_trunc('hour',reserved_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') END;
    IF slot_time<>current_slot OR reserved_at>=slot_time+interval '5 minutes' OR role_value='scheduled' AND extract(hour FROM slot_time AT TIME ZONE 'Asia/Tokyo') NOT IN(9,12,15,18,20,21,22,23)
     OR octet_length(p_input->>'eventWire')>1024 THEN IF p_operation='confirm_delivery' THEN RETURN 'false'::jsonb;END IF;RETURN jsonb_build_object('status','denied');END IF;
    event_value:=(p_input->>'eventWire')::jsonb;event_id_value:=event_value->>'eventId';
    IF event_id_value !~ '^review_evt_[0-9a-f]{64}$' OR event_value->>'name'<>(CASE role_value WHEN 'batch' THEN 'review.pickup_slot' ELSE 'review.sweep_slot' END) OR event_value->>'timestamp' IS DISTINCT FROM p_input->>'slot'
     OR event_value->'cursor' IS DISTINCT FROM 'null'::jsonb OR event_value->'data' IS DISTINCT FROM jsonb_build_object('role',role_value,'slot',p_input->'slot','source_commit',p_input#>'{source,commit}','runtime_manifest_sha256',p_input#>'{source,runtimeManifestSha256}','bootstrap_sha256',p_input#>'{source,bootstrapSha256}')
     OR (SELECT count(*) FROM jsonb_object_keys(event_value))<>5 THEN IF p_operation='confirm_delivery' THEN RETURN 'false'::jsonb;END IF;RETURN jsonb_build_object('status','denied');END IF;
    SELECT * INTO o FROM review_mcp_events.outbox WHERE role_name=actor AND slot=slot_time FOR UPDATE;
    IF p_operation='reserve_delivery' THEN
     IF FOUND AND(o.state<>'retryable' OR o.attempts>=3 OR o.last_attempt>reserved_at-interval '30 seconds' OR o.subscription_id<>p_input->>'id' OR o.version<>r.version OR o.event_id<>event_id_value OR o.event_wire<>p_input->>'eventWire') THEN RETURN jsonb_build_object('status','denied');END IF;
     reservation:=(p_input->>'reservationId')::uuid;
     IF NOT FOUND THEN INSERT INTO review_mcp_events.outbox VALUES(actor,slot_time,p_input->>'id',r.version,event_id_value,p_input->>'eventWire','reserved',1,reservation,reserved_at,reserved_at,NULL);
     ELSE UPDATE review_mcp_events.outbox SET attempts=attempts+1,state='reserved',reservation_id=reservation,last_attempt=reserved_at,receipt=NULL WHERE role_name=actor AND slot=slot_time;END IF;
     SELECT * INTO STRICT o FROM review_mcp_events.outbox WHERE role_name=actor AND slot=slot_time;
     RETURN jsonb_build_object('status','reserved','reservationId',reservation,'attempt',o.attempts,'eventWire',o.event_wire);
    ELSE
     IF NOT FOUND OR o.state<>'reserved' OR o.reservation_id<>(p_input->>'reservationId')::uuid OR o.version<>r.version OR o.event_id<>event_id_value OR o.event_wire<>p_input->>'eventWire' THEN RETURN 'false'::jsonb;END IF;
     PERFORM review_mcp_auth.assert_authorized((p_input#>>'{identity,subject}')::uuid,(p_input#>>'{identity,clientId}')::uuid,p_input#>>'{identity,audience}',(p_input#>>'{session,sessionId}')::uuid,p_input->>'authorizationRevision');
     -- Outbox and authoritative issuer locks are held through the CAS.
     reserved_at:=review_mcp_events.reservation_clock();now_ms:=floor(extract(epoch FROM reserved_at)*1000)::bigint;
     IF reserved_at<r.last_clock THEN RETURN 'false'::jsonb;END IF;
     UPDATE review_mcp_events.role_state SET last_clock=greatest(last_clock,reserved_at) WHERE role_name=actor;
     IF reserved_at<slot_time OR reserved_at>=slot_time+interval '5 minutes' OR(r.subscription->>'expiresAt')::bigint<=now_ms THEN RETURN 'false'::jsonb;END IF;
     UPDATE review_mcp_events.outbox SET state='dispatching' WHERE role_name=actor AND slot=slot_time;RETURN 'true'::jsonb;
    END IF;
   ELSIF p_operation='complete_delivery' THEN
    slot_time:=(p_input->>'slot')::timestamptz;SELECT * INTO o FROM review_mcp_events.outbox WHERE role_name=actor AND slot=slot_time FOR UPDATE;
    IF NOT FOUND OR o.reservation_id<>(p_input->>'reservationId')::uuid OR o.version<>(p_input->>'version')::bigint OR o.event_id<>p_input->>'eventId' OR o.state NOT IN('reserved','dispatching') OR p_input->>'outcome' NOT IN('accepted','retryable','rejected','unknown','blocked') THEN RETURN 'false'::jsonb;END IF;
    result:=p_input->'receipt';
    IF result IS NOT NULL AND result<>'null'::jsonb AND(
      jsonb_typeof(result)<>'object' OR octet_length(result::text)>512
      OR NOT(result ?& ARRAY['status','attempted','body_bytes','response_bytes'])
      OR EXISTS(SELECT FROM jsonb_object_keys(result) k WHERE k NOT IN('status','reason','attempted','body_bytes','response_bytes','http_status'))
      OR result->>'status' NOT IN('accepted','failed') OR jsonb_typeof(result->'attempted')<>'boolean'
      OR jsonb_typeof(result->'body_bytes')<>'number' OR jsonb_typeof(result->'response_bytes')<>'number'
      OR (result->>'body_bytes')::integer NOT BETWEEN 0 AND 1024 OR (result->>'response_bytes')::bigint NOT BETWEEN 0 AND 2147483647
      OR result->>'status'='failed' AND(result->>'reason' IN('invalid_input','unsafe_destination','dns_failed','timeout','transport_failed','redirect','http_rejected','response_limit','challenge_failed')) IS DISTINCT FROM TRUE
      OR result->>'status'='accepted' AND(result ? 'reason' OR NOT(result ? 'http_status') OR(result->>'response_bytes')::integer>4096)
    ) THEN RETURN 'false'::jsonb;END IF;
    -- A caller cannot turn an ambiguous dispatch into a retry or a success.
    IF p_input->>'outcome'='accepted' AND(o.state='dispatching' AND result->>'status'='accepted' AND result->>'attempted'='true' AND(result->>'http_status')::integer BETWEEN 200 AND 299) IS DISTINCT FROM TRUE THEN RETURN 'false'::jsonb;END IF;
    IF p_input->>'outcome'='retryable' AND(result->>'status'='failed' AND((result->>'attempted'='false' AND result->>'reason' IN('timeout','dns_failed')) OR(result->>'attempted'='true' AND result->>'reason'='http_rejected' AND(result->>'http_status')::integer IN(429,500,502,503,504)))) IS DISTINCT FROM TRUE THEN RETURN 'false'::jsonb;END IF;
    IF result->>'status'='failed' AND result->>'attempted'='true' AND(result->>'reason' IN('timeout','transport_failed','response_limit') OR(result->>'http_status')::integer BETWEEN 200 AND 299) AND p_input->>'outcome'<>'unknown' THEN RETURN 'false'::jsonb;END IF;
    IF o.state='dispatching' AND(result IS NULL OR result='null'::jsonb) AND p_input->>'outcome'<>'unknown' THEN RETURN 'false'::jsonb;END IF;
    UPDATE review_mcp_events.outbox SET state=p_input->>'outcome',receipt=result WHERE role_name=actor AND slot=slot_time;RETURN 'true'::jsonb;
   END IF;
   RETURN jsonb_build_object('status','denied');
  EXCEPTION WHEN OTHERS THEN
   IF p_operation='authorize' THEN RETURN jsonb_build_object('active',false);
   ELSIF p_operation='control_reserve' THEN RETURN NULL;
   ELSIF p_operation IN('control_complete','remove_subscription','confirm_delivery','complete_delivery') THEN RETURN 'false'::jsonb;
   ELSIF p_operation='begin_verification' THEN RETURN jsonb_build_object('status','denied','reason','conflict');
   ELSE RETURN jsonb_build_object('status','denied');END IF;
  END;
 END;
 $function$;
 ALTER FUNCTION review_mcp_events.call(text,jsonb) OWNER TO review_mcp_events_owner;
 REVOKE ALL ON SCHEMA review_mcp_events FROM PUBLIC;
 REVOKE ALL ON ALL TABLES IN SCHEMA review_mcp_events FROM PUBLIC;
 REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_mcp_events FROM PUBLIC;
 FOR actor IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN('anon','authenticated','service_role','grok_second_pass','cursor_batch_reviewer') LOOP
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA review_mcp_events FROM %I',actor);
  EXECUTE format('REVOKE ALL ON SCHEMA review_mcp_events FROM %I',actor);
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_mcp_events FROM %I',actor);
 END LOOP;
 GRANT USAGE ON SCHEMA review_mcp_events TO grok_second_pass,cursor_batch_reviewer;
 GRANT EXECUTE ON FUNCTION review_mcp_events.call(text,jsonb) TO grok_second_pass,cursor_batch_reviewer;
 SET LOCAL ROLE NONE;
 IF non_super_install THEN
  REVOKE review_mcp_events_owner FROM postgres GRANTED BY postgres;
  REVOKE review_mcp_auth_owner FROM postgres GRANTED BY postgres;
 END IF;
 IF EXISTS(SELECT FROM pg_auth_members m JOIN pg_catalog.pg_roles owner_role ON owner_role.oid=m.roleid OR owner_role.oid=m.member
   WHERE owner_role.rolname IN('review_mcp_events_owner','review_mcp_auth_owner')
   AND NOT(m.roleid=owner_role.oid AND m.member=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='postgres') AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option)) THEN
   RAISE EXCEPTION 'review_mcp_events_installer_restore_failed' USING ERRCODE='42501';
 END IF;
END;
$migration$;
COMMIT;
