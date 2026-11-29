-- Optional PostgreSQL go-live queue pickup for a scheduled cloud reviewer.
-- Applying this migration never changes mode, triggers, credentials or usage.
-- Explicit pull-mode.sql cutover is separate; existing Cursor modes remain.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $migration$
BEGIN
  IF to_regclass('cursor_review.config') IS NULL THEN RETURN; END IF;
  IF to_regclass('cursor_review.groups') IS NULL
     OR to_regclass('cursor_review.batches') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='cursor_batch_reviewer') THEN
    RAISE EXCEPTION 'Incomplete optional reviewer queue; stop and inspect';
  END IF;

  ALTER TABLE cursor_review.config DROP CONSTRAINT IF EXISTS config_mode_check;
  ALTER TABLE cursor_review.config ADD CONSTRAINT config_mode_check
    CHECK (mode IN ('disabled','shadow','active','pull'));

  CREATE OR REPLACE FUNCTION cursor_review.claim_ready(owner_id uuid)
  RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, cursor_review
  SET lock_timeout = '1s'
  AS $claim$
  DECLARE
    cfg cursor_review.config%ROWTYPE;
    g cursor_review.groups%ROWTYPE;
    b cursor_review.batches%ROWTYPE;
    reserved_at timestamptz;
    today date;
    result jsonb := jsonb_build_object('status','unavailable');
  BEGIN
    IF owner_id IS NULL THEN
      RAISE EXCEPTION 'Fresh owner UUID required' USING ERRCODE='22023';
    END IF;
    -- The old dispatcher uses this same lock. Neither transport can race a
    -- budget rollover/group claim, including during an explicit cutover.
    IF NOT pg_try_advisory_xact_lock(hashtextextended('cursor-review:dispatch',0)) THEN
      RETURN result;
    END IF;
    SELECT * INTO cfg FROM cursor_review.config WHERE id FOR UPDATE;
    IF cfg.mode IS DISTINCT FROM 'pull' THEN RETURN result; END IF;

    -- A timed-out caller must not use the same owner to claim another group.
    -- Checking retained rows is intentionally stronger than idempotency.
    IF EXISTS (SELECT 1 FROM cursor_review.batches q WHERE q.owner_id=claim_ready.owner_id) THEN
      RETURN result;
    END IF;

    FOR b IN SELECT * FROM cursor_review.batches
      WHERE state IN ('dispatched','running') AND lease_until<=clock_timestamp()
      ORDER BY lease_until LIMIT 4 FOR UPDATE SKIP LOCKED
    LOOP
      UPDATE cursor_review.batches SET state='failed',finished_at=clock_timestamp() WHERE id=b.id;
      UPDATE cursor_review.groups SET blocked='lease_expired' WHERE id=b.group_id;
    END LOOP;
    -- Same grouping, eligibility, collection deadline and two-round ceiling
    -- as dispatch_ready(). Inspect at most four candidates; claim at most
    -- one. No provider request or unbounded polling occurs in this function.
    FOR g IN SELECT * FROM cursor_review.groups q
      WHERE q.blocked IS NULL AND NOT q.live_ids <@ q.covered_ids
        AND q.created_at>clock_timestamp()-interval '24 hours'
        AND EXISTS (SELECT 1 FROM public.stream s
          WHERE s.id=ANY(q.live_ids) AND s.status='live' AND NOT s.is_hidden)
        AND NOT EXISTS (SELECT 1 FROM cursor_review.batches r
          WHERE r.group_id=q.id AND r.state IN ('dispatched','running'))
        AND (q.ready_at<=clock_timestamp() OR NOT EXISTS (
          SELECT 1 FROM public.stream s
          WHERE s.id=ANY(q.stream_ids) AND s.status='scheduled' AND NOT s.is_hidden
        ))
      ORDER BY q.ready_at,q.id LIMIT 4 FOR UPDATE SKIP LOCKED
    LOOP
      IF g.runs>=2 THEN
        UPDATE cursor_review.groups SET blocked='followup_limit' WHERE id=g.id;
        CONTINUE;
      END IF;
      -- Sample once after ownership/expiry work and candidate eligibility.
      -- The UTC budget reservation and lease share this instant even when
      -- earlier lock waits/checks crossed midnight.
      reserved_at := clock_timestamp();
      today := (reserved_at AT TIME ZONE 'UTC')::date;
      IF cfg.budget_day<>today THEN
        UPDATE cursor_review.config SET budget_day=today,dispatched=0 WHERE id;
        cfg.budget_day := today;
        cfg.dispatched := 0;
      END IF;
      EXIT WHEN cfg.dispatched>=cfg.daily_limit;
      -- Lease begins at reservation, never at the prior poll/capture time.
      INSERT INTO cursor_review.batches(group_id,stream_ids,live_ids,state,owner_id,lease_until)
        VALUES(g.id,g.stream_ids,g.live_ids,'running',owner_id,reserved_at+interval '30 minutes')
        RETURNING * INTO b;
      UPDATE cursor_review.groups SET runs=runs+1 WHERE id=g.id;
      UPDATE cursor_review.config SET dispatched=dispatched+1 WHERE id;
      result := jsonb_build_object('status','claimed','batch_id',b.id,
        'stream_ids',b.stream_ids,'lease_until',b.lease_until);
      EXIT;
    END LOOP;

    -- Existing seven-day diagnostic retention. Never prune an active lease;
    -- failed/expired groups are retained until this bounded maintenance step.
    DELETE FROM cursor_review.groups WHERE id IN (
      SELECT q.id FROM cursor_review.groups q
      WHERE q.created_at<clock_timestamp()-interval '7 days'
        AND NOT EXISTS (SELECT 1 FROM cursor_review.batches r
          WHERE r.group_id=q.id AND r.state IN ('dispatched','running'))
      ORDER BY created_at,id LIMIT 32
    );
    RETURN result;
  END $claim$;

  REVOKE ALL ON FUNCTION cursor_review.claim_ready(uuid)
    FROM PUBLIC,anon,authenticated,service_role,grok_second_pass;
  GRANT EXECUTE ON FUNCTION cursor_review.claim_ready(uuid) TO cursor_batch_reviewer;
END $migration$;
COMMIT;
