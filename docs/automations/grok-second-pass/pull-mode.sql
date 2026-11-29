-- Explicit PostgreSQL cutover only. This is NOT run by a build/migration.
-- psql SESSION connection: -f docs/automations/grok-second-pass/pull-mode.sql
-- Default refuses every active batch/uncovered unblocked group. For inspected
-- backlog only, pass reconcile JSON with EXACT group_ids and batch_ids,
-- reason (12..1024 characters) and confirmed_stopped:true. The operator must
-- record evidence that every prior reviewer process/delivery has stopped.
-- Reconciled work is failed/blocked, retained for diagnosis, never replayed.
-- Review the complete IDs narrowly first; never print queue config secrets.
-- This script preserves all budgets, credentials and existing editorial grants.
-- Set CURSOR_REVIEW_BATCH_ENABLED=false separately; pull mode itself sends no
-- Cursor HTTP even before that old drain is stopped.
\set ON_ERROR_STOP on
\if :{?reconcile}
\else
\set reconcile '{"batch_ids":[],"group_ids":[],"reason":"","confirmed_stopped":false}'
\endif
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='10s';
SET LOCAL search_path=pg_catalog;
SELECT set_config('tsukimi.pull_reconciliation', :'reconcile', true);

DO $cutover$
DECLARE
  evidence jsonb := current_setting('tsukimi.pull_reconciliation')::jsonb;
  expected_batches uuid[];
  expected_groups uuid[];
  actual_batches uuid[];
  actual_groups uuid[];
  previous_mode text;
  status_type text;
  trigger_inventory_valid boolean;
BEGIN
  IF to_regprocedure('cursor_review.claim_ready(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Apply migration 0119 and verify the cloud runtime before pull cutover';
  END IF;
  IF jsonb_typeof(evidence) IS DISTINCT FROM 'object'
     OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(evidence) k)
       IS DISTINCT FROM ARRAY['batch_ids','confirmed_stopped','group_ids','reason']::text[]
     OR jsonb_typeof(evidence->'batch_ids') IS DISTINCT FROM 'array'
     OR jsonb_typeof(evidence->'group_ids') IS DISTINCT FROM 'array'
     OR jsonb_typeof(evidence->'reason') IS DISTINCT FROM 'string'
     OR jsonb_typeof(evidence->'confirmed_stopped') IS DISTINCT FROM 'boolean'
     OR jsonb_array_length(evidence->'batch_ids')>256
     OR jsonb_array_length(evidence->'group_ids')>256 THEN
    RAISE EXCEPTION 'Invalid bounded reconciliation evidence';
  END IF;
  SELECT coalesce(array_agg(v::uuid ORDER BY v::uuid),'{}'::uuid[]) INTO expected_batches
    FROM jsonb_array_elements_text(evidence->'batch_ids') v;
  SELECT coalesce(array_agg(v::uuid ORDER BY v::uuid),'{}'::uuid[]) INTO expected_groups
    FROM jsonb_array_elements_text(evidence->'group_ids') v;
  IF cardinality(expected_batches)<>(SELECT count(DISTINCT v) FROM unnest(expected_batches) v)
     OR cardinality(expected_groups)<>(SELECT count(DISTINCT v) FROM unnest(expected_groups) v) THEN
    RAISE EXCEPTION 'Duplicate reconciliation IDs';
  END IF;
  IF cardinality(expected_batches)+cardinality(expected_groups)>0
     AND (evidence->'confirmed_stopped'<>'true'::jsonb
       OR char_length(evidence->>'reason') NOT BETWEEN 12 AND 1024) THEN
    RAISE EXCEPTION 'Exact backlog reconciliation requires recorded stopped-process evidence';
  END IF;

  -- Fence ordinary capture and both dispatchers before comparing exact state.
  LOCK TABLE public.stream,cursor_review.config,cursor_review.groups,cursor_review.batches
    IN SHARE ROW EXCLUSIVE MODE;
  SELECT format_type(atttypid,atttypmod) INTO status_type FROM pg_attribute
    WHERE attrelid='public.stream'::regclass AND attname='status' AND NOT attisdropped;
  -- Inspect every caller of either reviewer function, on any relation, plus
  -- the four expected names even if their function was replaced. Exact
  -- definitions include event/row timing, status column and live-only guards.
  WITH expected(name,function_name,operation,condition) AS (
    VALUES
      ('trg_notify_grok_second_pass_ins','public.notify_grok_second_pass','INSERT',
        format('((new.is_hidden = false) AND (new.status = %L::%s))','live',status_type)),
      ('trg_notify_grok_second_pass_upd','public.notify_grok_second_pass','UPDATE OF status',
        format('((new.is_hidden = false) AND (new.status = %L::%s) AND (old.status IS DISTINCT FROM new.status))','live',status_type)),
      ('cursor_review_live_insert','cursor_review.enqueue_stream','INSERT',
        format('((new.is_hidden = false) AND (new.status = %L::%s))','live',status_type)),
      ('cursor_review_live_update','cursor_review.enqueue_stream','UPDATE OF status',
        format('((new.is_hidden = false) AND (new.status = %L::%s) AND (old.status IS DISTINCT FROM new.status))','live',status_type))
  ), actual AS (
    SELECT t.* FROM pg_trigger t WHERE NOT t.tgisinternal AND (
      t.tgfoid IN (to_regprocedure('public.notify_grok_second_pass()'),
        to_regprocedure('cursor_review.enqueue_stream()'))
      OR (t.tgrelid='public.stream'::regclass AND t.tgname IN (
        'trg_notify_grok_second_pass_ins','trg_notify_grok_second_pass_upd',
        'cursor_review_live_insert','cursor_review_live_update')))
  )
  SELECT count(*)=4 AND bool_and(coalesce(
    t.tgrelid='public.stream'::regclass
      AND pg_get_triggerdef(t.oid)=format(
        'CREATE TRIGGER %I AFTER %s ON public.stream FOR EACH ROW WHEN (%s) EXECUTE FUNCTION %s()',
        e.name,e.operation,e.condition,e.function_name),false))
    INTO trigger_inventory_valid FROM actual t LEFT JOIN expected e ON e.name=t.tgname;
  IF status_type IS NULL OR trigger_inventory_valid IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Unknown reviewer trigger inventory or definition; stop and inspect';
  END IF;
  SELECT mode INTO previous_mode FROM cursor_review.config WHERE id FOR UPDATE;
  IF previous_mode IS NULL OR previous_mode NOT IN ('disabled','shadow','active','pull') THEN
    RAISE EXCEPTION 'Unknown reviewer mode; stop and inspect';
  END IF;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO actual_batches
    FROM cursor_review.batches WHERE state IN ('dispatched','running');
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO actual_groups
    FROM cursor_review.groups WHERE blocked IS NULL AND NOT live_ids <@ covered_ids;
  IF actual_batches IS DISTINCT FROM expected_batches OR actual_groups IS DISTINCT FROM expected_groups THEN
    RAISE EXCEPTION 'Active/pending backlog differs from exact reconciliation; inspect before cutover';
  END IF;

  UPDATE cursor_review.batches SET state='failed',finished_at=clock_timestamp()
    WHERE id=ANY(expected_batches);
  UPDATE cursor_review.groups SET blocked='pull_cutover_reconciled'
    WHERE id=ANY(expected_groups);
  ALTER TABLE public.stream DISABLE TRIGGER trg_notify_grok_second_pass_ins;
  ALTER TABLE public.stream DISABLE TRIGGER trg_notify_grok_second_pass_upd;
  ALTER TABLE public.stream ENABLE TRIGGER cursor_review_live_insert;
  ALTER TABLE public.stream ENABLE TRIGGER cursor_review_live_update;
  UPDATE cursor_review.config SET mode='pull' WHERE id;
  RAISE NOTICE 'Pull cutover complete; prior mode %, reconciled batches %, groups %; counters preserved',
    previous_mode,cardinality(expected_batches),cardinality(expected_groups);
END $cutover$;
COMMIT;

-- Safe bounded confirmation: IDs/counts/trigger states only, no endpoint/key.
SELECT mode,daily_limit,budget_day,dispatched FROM cursor_review.config WHERE id;
SELECT tgrelid::regclass AS relation,tgname,tgenabled FROM pg_trigger
  WHERE NOT tgisinternal AND (
    tgfoid IN (to_regprocedure('public.notify_grok_second_pass()'),
      to_regprocedure('cursor_review.enqueue_stream()'))
    OR (tgrelid='public.stream'::regclass AND tgname IN (
      'trg_notify_grok_second_pass_ins','trg_notify_grok_second_pass_upd',
      'cursor_review_live_insert','cursor_review_live_update')))
  ORDER BY relation,tgname;
