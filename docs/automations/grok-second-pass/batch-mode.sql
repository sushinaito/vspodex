-- Explicit installation/rollback only; never run as part of a build.
-- psql SESSION connection with -v mode=shadow|active|disabled -f this-file.
-- Credentials belong in cursor_review.config via secret parameters, not here.
-- Active mode requires the separate batch-aware automation and worker drain
-- to have passed the isolated experiment. See BATCHING.md.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='10s';
SELECT set_config('tsukimi.cursor_target_mode', :'mode', true);
DO $$
DECLARE target text := current_setting('tsukimi.cursor_target_mode');
BEGIN
  IF target NOT IN ('disabled','shadow','active') THEN RAISE EXCEPTION 'Invalid mode'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stream'::regclass AND tgname='trg_notify_grok_second_pass_ins')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.stream'::regclass AND tgname='trg_notify_grok_second_pass_upd') THEN
    RAISE EXCEPTION 'Expected legacy hook triggers missing; stop and inspect';
  END IF;
  IF target='active' THEN
    IF EXISTS (SELECT 1 FROM cursor_review.batches WHERE state IN ('dispatched','running'))
       OR EXISTS (SELECT 1 FROM cursor_review.groups WHERE NOT live_ids <@ covered_ids) THEN
      RAISE EXCEPTION 'Drain/archive shadow or rollback backlog before activation; do not replay it';
    END IF;
    IF EXISTS (SELECT 1 FROM cursor_review.config cfg JOIN public.private_grok_webhook old ON cfg.url=old.url) THEN
      RAISE EXCEPTION 'Batch destination must differ from the legacy single-stream hook';
    END IF;
    ALTER TABLE public.stream DISABLE TRIGGER trg_notify_grok_second_pass_ins;
    ALTER TABLE public.stream DISABLE TRIGGER trg_notify_grok_second_pass_upd;
  ELSE
    -- Invalidate old batch owners BEFORE restoring legacy delivery. Running
    -- agents can still read, but their guarded writes fail immediately.
    UPDATE cursor_review.batches SET state='failed',finished_at=now() WHERE state IN ('dispatched','running');
    UPDATE cursor_review.groups SET blocked='mode_changed' WHERE NOT live_ids <@ covered_ids;
    ALTER TABLE public.stream ENABLE TRIGGER trg_notify_grok_second_pass_ins;
    ALTER TABLE public.stream ENABLE TRIGGER trg_notify_grok_second_pass_upd;
  END IF;
  UPDATE cursor_review.config SET mode=target WHERE id;
  IF target='disabled' THEN
    ALTER TABLE public.stream DISABLE TRIGGER cursor_review_live_insert;
    ALTER TABLE public.stream DISABLE TRIGGER cursor_review_live_update;
  ELSE
    ALTER TABLE public.stream ENABLE TRIGGER cursor_review_live_insert;
    ALTER TABLE public.stream ENABLE TRIGGER cursor_review_live_update;
  END IF;
END $$;
COMMIT;
