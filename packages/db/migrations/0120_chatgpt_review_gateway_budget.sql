-- Inert, opt-in PostgreSQL HTTPS reviewer accounting. No schedule, queue mode,
-- trigger, credential or product privilege changes. Apply by hand after 0119.
-- Request admission commits separately before work; serialized response bytes
-- are charged within the product transaction before its COMMIT.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $migration$
BEGIN
  IF to_regclass('cursor_review.batches') IS NULL
     OR to_regprocedure('cursor_review.claim_ready(uuid)') IS NULL
     OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='grok_second_pass')
     OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='cursor_batch_reviewer') THEN
    RAISE NOTICE 'Optional reviewer gateway prerequisites absent; no changes';
    RETURN;
  END IF;

  CREATE SCHEMA IF NOT EXISTS review_cloud;
  CREATE TABLE IF NOT EXISTS review_cloud.daily(
    role_name text PRIMARY KEY CHECK(role_name IN('grok_second_pass','cursor_batch_reviewer')),
    budget_day date NOT NULL DEFAULT(clock_timestamp()AT TIME ZONE 'UTC')::date,
    requests integer NOT NULL DEFAULT 0 CHECK(requests BETWEEN 0 AND CASE WHEN role_name='grok_second_pass' THEN 1024 ELSE 1536 END),
    wire_bytes bigint NOT NULL DEFAULT 0 CHECK(wire_bytes BETWEEN 0 AND CASE WHEN role_name='grok_second_pass' THEN 8388608 ELSE 4194304 END),
    run_starts integer NOT NULL DEFAULT 0 CHECK(run_starts BETWEEN 0 AND CASE WHEN role_name='grok_second_pass' THEN 8 ELSE 24 END)
  );
  INSERT INTO review_cloud.daily(role_name)VALUES('grok_second_pass'),('cursor_batch_reviewer') ON CONFLICT DO NOTHING;
  CREATE TABLE IF NOT EXISTS review_cloud.runs(
    run_id uuid PRIMARY KEY,
    role_name text NOT NULL REFERENCES review_cloud.daily(role_name),
    started_at timestamptz NOT NULL,
    lease_until timestamptz NOT NULL,
    requests integer NOT NULL DEFAULT 0 CHECK(requests BETWEEN 0 AND CASE WHEN role_name='grok_second_pass' THEN 128 ELSE 64 END),
    wire_bytes bigint NOT NULL DEFAULT 0 CHECK(wire_bytes BETWEEN 0 AND CASE WHEN role_name='grok_second_pass' THEN 1048576 ELSE 524288 END),
    reverse_attempted boolean NOT NULL DEFAULT false,
    CHECK(lease_until>started_at AND lease_until<=started_at+CASE WHEN role_name='grok_second_pass' THEN interval '60 minutes' ELSE interval '30 minutes' END)
  );
  CREATE INDEX IF NOT EXISTS review_cloud_run_retention ON review_cloud.runs(started_at,run_id);
  ALTER TABLE review_cloud.daily ENABLE ROW LEVEL SECURITY;
  ALTER TABLE review_cloud.runs ENABLE ROW LEVEL SECURITY;

  -- Private internal maintenance. It cannot grant/reset budgets or erase an
  -- active queue owner. SKIP LOCKED avoids waiting behind another actor's work.
  CREATE OR REPLACE FUNCTION review_cloud.prune_expired(p_now timestamptz)
  RETURNS void LANGUAGE sql SECURITY INVOKER
  SET search_path=pg_catalog,review_cloud
  AS $prune$
    WITH selected AS MATERIALIZED(
      SELECT r.run_id FROM review_cloud.runs r
      WHERE r.started_at<p_now-interval '7 days' AND r.lease_until<=p_now
        AND(r.role_name='grok_second_pass' OR NOT EXISTS(
          SELECT 1 FROM cursor_review.batches b WHERE b.owner_id=r.run_id AND b.state IN('dispatched','running')))
      ORDER BY r.started_at,r.run_id LIMIT 32 FOR UPDATE OF r SKIP LOCKED
    ) DELETE FROM review_cloud.runs r USING selected s WHERE r.run_id=s.run_id;
  $prune$;

  CREATE OR REPLACE FUNCTION review_cloud.admit(p_run uuid,p_operation text)
  RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,review_cloud SET lock_timeout='1s' SET statement_timeout='3s'
  AS $admit$
  DECLARE
    actor text:=session_user;
    daily_row review_cloud.daily%ROWTYPE;
    run_row review_cloud.runs%ROWTYPE;
    reserved_at timestamptz;
    today date;
    daily_limit integer;
    run_limit integer;
    starts_limit integer;
    new_run boolean;
  BEGIN
    IF actor NOT IN('grok_second_pass','cursor_batch_reviewer')
       OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=actor AND rolcanlogin) THEN
      RAISE EXCEPTION 'review_cloud_role_denied' USING ERRCODE='42501';
    END IF;
    IF p_operation IS NULL OR p_operation NOT IN('capabilities','scope','read','lookup_identities',
      'find_collaborators','classification','mutate','create_event','upsert_twitch','claim_ready','finish')
      OR(actor='grok_second_pass' AND p_operation IN('claim_ready','finish')) THEN
      RAISE EXCEPTION 'review_cloud_operation_denied' USING ERRCODE='22023';
    END IF;
    IF p_operation IN('capabilities','claim_ready') AND p_run IS NOT NULL THEN
      RAISE EXCEPTION 'review_cloud_unexpected_run' USING ERRCODE='22023';
    END IF;
    IF p_operation NOT IN('capabilities','claim_ready') AND p_run IS NULL THEN
      RAISE EXCEPTION 'review_cloud_run_required' USING ERRCODE='22023';
    END IF;
    daily_limit:=CASE WHEN actor='grok_second_pass' THEN 1024 ELSE 1536 END;
    run_limit:=CASE WHEN actor='grok_second_pass' THEN 128 ELSE 64 END;
    starts_limit:=CASE WHEN actor='grok_second_pass' THEN 8 ELSE 24 END;
    new_run:=actor='grok_second_pass' AND p_operation='scope';
    SELECT * INTO STRICT daily_row FROM review_cloud.daily d WHERE d.role_name=actor FOR UPDATE;
    IF p_run IS NOT NULL THEN
      SELECT * INTO run_row FROM review_cloud.runs r WHERE r.run_id=p_run FOR UPDATE;
      IF new_run AND FOUND THEN
        RAISE EXCEPTION 'review_cloud_run_already_registered' USING ERRCODE='55000';
      ELSIF NOT new_run AND NOT FOUND THEN
        RAISE EXCEPTION 'review_cloud_run_missing' USING ERRCODE='55000';
      ELSIF NOT new_run AND run_row.role_name<>actor THEN
        RAISE EXCEPTION 'review_cloud_run_role_denied' USING ERRCODE='42501';
      END IF;
    END IF;
    -- One clock sample after all accounting locks. No caller-controlled clock,
    -- cap, role or reset; rollover and lease use this same reservation instant.
    reserved_at:=clock_timestamp();today:=(reserved_at AT TIME ZONE 'UTC')::date;
    IF NOT new_run AND p_run IS NOT NULL AND run_row.lease_until<=reserved_at THEN
      RAISE EXCEPTION 'review_cloud_run_expired' USING ERRCODE='55000';
    END IF;
    IF daily_row.budget_day<>today THEN
      UPDATE review_cloud.daily SET budget_day=today,requests=0,wire_bytes=0,run_starts=0 WHERE role_name=actor;
      daily_row.requests:=0;daily_row.wire_bytes:=0;daily_row.run_starts:=0;
    END IF;
    IF daily_row.requests>=daily_limit THEN
      RAISE EXCEPTION 'review_cloud_requests_day_exhausted' USING ERRCODE='54000',
        DETAIL=format('limit=%s remaining=0 required=1',daily_limit);
    END IF;
    IF new_run AND daily_row.run_starts>=starts_limit THEN
      RAISE EXCEPTION 'review_cloud_run_start_day_exhausted' USING ERRCODE='54000',
        DETAIL=format('limit=%s remaining=0 required=1',starts_limit);
    END IF;
    IF NOT new_run AND p_run IS NOT NULL AND run_row.requests>=run_limit THEN
      RAISE EXCEPTION 'review_cloud_requests_run_exhausted' USING ERRCODE='54000',
        DETAIL=format('limit=%s remaining=0 required=1',run_limit);
    END IF;
    IF p_operation='find_collaborators' AND run_row.reverse_attempted THEN
      RAISE EXCEPTION 'review_cloud_reverse_already_attempted' USING ERRCODE='54000';
    END IF;
    IF new_run THEN
      BEGIN
        INSERT INTO review_cloud.runs(run_id,role_name,started_at,lease_until,requests)
          VALUES(p_run,actor,reserved_at,reserved_at+interval '60 minutes',1);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'review_cloud_run_already_registered' USING ERRCODE='55000';
      END;
    ELSIF p_run IS NOT NULL THEN
      UPDATE review_cloud.runs SET requests=requests+1,
        reverse_attempted=reverse_attempted OR p_operation='find_collaborators' WHERE run_id=p_run;
    END IF;
    UPDATE review_cloud.daily SET requests=requests+1,run_starts=run_starts+CASE WHEN new_run THEN 1 ELSE 0 END WHERE role_name=actor;
    PERFORM review_cloud.prune_expired(reserved_at);
    RETURN true;
  END $admit$;

  -- Called INSIDE claim_ready's product transaction, and only when claimed.
  -- Verify without acquiring a queue lock after accounting locks: finish holds
  -- its own queue write lock before charge(), so the inverse would deadlock.
  CREATE OR REPLACE FUNCTION review_cloud.register_batch(p_run uuid)
  RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,review_cloud SET lock_timeout='1s' SET statement_timeout='3s'
  AS $register$
  DECLARE
    actor text:=session_user;
    daily_row review_cloud.daily%ROWTYPE;
    batch_lease timestamptz;
    reserved_at timestamptz;
    today date;
  BEGIN
    IF actor<>'cursor_batch_reviewer'
       OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=actor AND rolcanlogin) THEN
      RAISE EXCEPTION 'review_cloud_role_denied' USING ERRCODE='42501';
    END IF;
    IF p_run IS NULL THEN RAISE EXCEPTION 'review_cloud_run_required' USING ERRCODE='22023';END IF;
    SELECT * INTO STRICT daily_row FROM review_cloud.daily d WHERE d.role_name=actor FOR UPDATE;
    IF EXISTS(SELECT 1 FROM review_cloud.runs WHERE run_id=p_run) THEN
      RAISE EXCEPTION 'review_cloud_run_already_registered' USING ERRCODE='55000';
    END IF;
    SELECT b.lease_until INTO batch_lease FROM cursor_review.batches b
      WHERE b.owner_id=p_run AND b.state='running';
    reserved_at:=clock_timestamp();today:=(reserved_at AT TIME ZONE 'UTC')::date;
    IF batch_lease IS NULL OR batch_lease<=reserved_at THEN
      RAISE EXCEPTION 'review_cloud_batch_not_running' USING ERRCODE='55000';
    END IF;
    IF batch_lease>reserved_at+interval '30 minutes' THEN
      RAISE EXCEPTION 'review_cloud_invalid_batch_lease' USING ERRCODE='55000';
    END IF;
    IF daily_row.budget_day<>today THEN
      UPDATE review_cloud.daily SET budget_day=today,requests=0,wire_bytes=0,run_starts=0 WHERE role_name=actor;
      daily_row.run_starts:=0;
    END IF;
    IF daily_row.run_starts>=24 THEN
      RAISE EXCEPTION 'review_cloud_run_start_day_exhausted' USING ERRCODE='54000',DETAIL='limit=24 remaining=0 required=1';
    END IF;
    BEGIN
      INSERT INTO review_cloud.runs(run_id,role_name,started_at,lease_until)
        VALUES(p_run,actor,reserved_at,batch_lease);
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'review_cloud_run_already_registered' USING ERRCODE='55000';
    END;
    UPDATE review_cloud.daily SET run_starts=run_starts+1 WHERE role_name=actor;
    RETURN true;
  END $register$;

  CREATE OR REPLACE FUNCTION review_cloud.charge(p_run uuid,p_wire_bytes integer)
  RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,review_cloud SET lock_timeout='1s' SET statement_timeout='3s'
  AS $charge$
  DECLARE
    actor text:=session_user;
    daily_row review_cloud.daily%ROWTYPE;
    run_row review_cloud.runs%ROWTYPE;
    reserved_at timestamptz;
    today date;
    daily_limit bigint;
    run_limit bigint;
  BEGIN
    IF actor NOT IN('grok_second_pass','cursor_batch_reviewer')
       OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=actor AND rolcanlogin) THEN
      RAISE EXCEPTION 'review_cloud_role_denied' USING ERRCODE='42501';
    END IF;
    IF p_wire_bytes IS NULL OR p_wire_bytes<0 THEN
      RAISE EXCEPTION 'review_cloud_invalid_bytes' USING ERRCODE='22023';
    END IF;
    daily_limit:=CASE WHEN actor='grok_second_pass' THEN 8388608 ELSE 4194304 END;
    run_limit:=CASE WHEN actor='grok_second_pass' THEN 1048576 ELSE 524288 END;
    SELECT * INTO STRICT daily_row FROM review_cloud.daily d WHERE d.role_name=actor FOR UPDATE;
    IF p_run IS NOT NULL THEN
      SELECT * INTO run_row FROM review_cloud.runs r WHERE r.run_id=p_run FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'review_cloud_run_missing' USING ERRCODE='55000';END IF;
      IF run_row.role_name<>actor THEN RAISE EXCEPTION 'review_cloud_run_role_denied' USING ERRCODE='42501';END IF;
    END IF;
    reserved_at:=clock_timestamp();today:=(reserved_at AT TIME ZONE 'UTC')::date;
    IF p_run IS NOT NULL AND run_row.lease_until<=reserved_at THEN
      RAISE EXCEPTION 'review_cloud_run_expired' USING ERRCODE='55000';
    END IF;
    IF daily_row.budget_day<>today THEN
      UPDATE review_cloud.daily SET budget_day=today,requests=0,wire_bytes=0,run_starts=0 WHERE role_name=actor;
      daily_row.wire_bytes:=0;
    END IF;
    IF p_wire_bytes>daily_limit-daily_row.wire_bytes THEN
      RAISE EXCEPTION 'review_cloud_bytes_day_exhausted' USING ERRCODE='54000',
        DETAIL=format('limit=%s remaining=%s required=%s',daily_limit,daily_limit-daily_row.wire_bytes,p_wire_bytes);
    END IF;
    IF p_run IS NOT NULL AND p_wire_bytes>run_limit-run_row.wire_bytes THEN
      RAISE EXCEPTION 'review_cloud_bytes_run_exhausted' USING ERRCODE='54000',
        DETAIL=format('limit=%s remaining=%s required=%s',run_limit,run_limit-run_row.wire_bytes,p_wire_bytes);
    END IF;
    IF p_run IS NOT NULL THEN
      UPDATE review_cloud.runs SET wire_bytes=wire_bytes+p_wire_bytes WHERE run_id=p_run;
    END IF;
    UPDATE review_cloud.daily SET wire_bytes=wire_bytes+p_wire_bytes WHERE role_name=actor;
    -- No queue-state check here: finish may already have changed running to
    -- completed/failed in this transaction. The copied lease remains fixed.
    RETURN true;
  END $charge$;

  -- Narrow fixed deadline receipt, never a run renewal or table projection.
  CREATE OR REPLACE FUNCTION review_cloud.run_deadline(p_run uuid)
  RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER
  SET search_path=pg_catalog,review_cloud SET lock_timeout='1s' SET statement_timeout='3s'
  AS $deadline$
  DECLARE
    actor text:=session_user;
    run_row review_cloud.runs%ROWTYPE;
  BEGIN
    IF actor NOT IN('grok_second_pass','cursor_batch_reviewer')
       OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=actor AND rolcanlogin) THEN
      RAISE EXCEPTION 'review_cloud_role_denied' USING ERRCODE='42501';
    END IF;
    IF p_run IS NULL THEN RAISE EXCEPTION 'review_cloud_run_required' USING ERRCODE='22023';END IF;
    SELECT * INTO run_row FROM review_cloud.runs r WHERE r.run_id=p_run;
    IF NOT FOUND THEN RAISE EXCEPTION 'review_cloud_run_missing' USING ERRCODE='55000';END IF;
    IF run_row.role_name<>actor THEN RAISE EXCEPTION 'review_cloud_run_role_denied' USING ERRCODE='42501';END IF;
    IF run_row.lease_until<=clock_timestamp() THEN
      RAISE EXCEPTION 'review_cloud_run_expired' USING ERRCODE='55000';
    END IF;
    RETURN run_row.lease_until;
  END $deadline$;

  REVOKE ALL ON SCHEMA review_cloud FROM PUBLIC,grok_second_pass,cursor_batch_reviewer;
  REVOKE ALL ON ALL TABLES IN SCHEMA review_cloud FROM PUBLIC,grok_second_pass,cursor_batch_reviewer;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_cloud FROM PUBLIC,grok_second_pass,cursor_batch_reviewer;
  -- Named revocations include existing service roles; PUBLIC alone is not enough.
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON SCHEMA review_cloud FROM anon;
    REVOKE ALL ON ALL TABLES IN SCHEMA review_cloud FROM anon;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_cloud FROM anon;
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON SCHEMA review_cloud FROM authenticated;
    REVOKE ALL ON ALL TABLES IN SCHEMA review_cloud FROM authenticated;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_cloud FROM authenticated;
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='service_role') THEN
    REVOKE ALL ON SCHEMA review_cloud FROM service_role;
    REVOKE ALL ON ALL TABLES IN SCHEMA review_cloud FROM service_role;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_cloud FROM service_role;
  END IF;
  GRANT USAGE ON SCHEMA review_cloud TO grok_second_pass,cursor_batch_reviewer;
  GRANT EXECUTE ON FUNCTION review_cloud.admit(uuid,text),review_cloud.charge(uuid,integer),review_cloud.run_deadline(uuid)
    TO grok_second_pass,cursor_batch_reviewer;
  GRANT EXECUTE ON FUNCTION review_cloud.register_batch(uuid) TO cursor_batch_reviewer;
END $migration$;
COMMIT;
