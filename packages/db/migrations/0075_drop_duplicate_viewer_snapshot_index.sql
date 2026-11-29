-- The valid primary key already covers (stream_id, sampled_at), with the
-- same ordering and operator classes as this secondary index (0029).
-- The migration tool wraps DDL in a transaction. Fail promptly if the table
-- is busy rather than waiting for an ACCESS EXCLUSIVE lock. A failed migration
-- rolls back completely; do not retry automatically or increase these limits.
-- See docs/runbook-migrations.md for preflight and rollback instructions.
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '8s';
DO $$
BEGIN
  IF to_regclass('public.stream_viewer_snapshot_stream_idx') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_index duplicate
    JOIN pg_index kept ON kept.indrelid = duplicate.indrelid
    WHERE duplicate.indexrelid = to_regclass('public.stream_viewer_snapshot_stream_idx')
      AND duplicate.indrelid = 'public.stream_viewer_snapshot'::regclass
      AND kept.indisprimary AND kept.indisvalid AND kept.indisready
      AND NOT duplicate.indisunique AND NOT duplicate.indisreplident
      AND duplicate.indkey = kept.indkey AND duplicate.indclass = kept.indclass
      AND duplicate.indcollation = kept.indcollation AND duplicate.indoption = kept.indoption
      AND duplicate.indnatts = kept.indnatts AND duplicate.indnkeyatts = kept.indnkeyatts
      AND duplicate.indpred IS NULL AND kept.indpred IS NULL
      AND duplicate.indexprs IS NULL AND kept.indexprs IS NULL
  ) THEN
    RAISE EXCEPTION 'Viewer snapshot index no longer duplicates a valid primary key; stop and review';
  END IF;
END $$;
DROP INDEX IF EXISTS public.stream_viewer_snapshot_stream_idx;
