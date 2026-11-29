-- Additive; conversion stays disabled until the compatible reader is deployed.
BEGIN;
SET LOCAL lock_timeout='500ms';
SET LOCAL statement_timeout='8s';
CREATE TABLE IF NOT EXISTS public.stream_viewer_rollup (
  stream_id uuid NOT NULL REFERENCES public.stream(id) ON DELETE CASCADE,
  bucket_start timestamptz NOT NULL,
  first_at timestamptz NOT NULL, first_viewers integer NOT NULL,
  last_at timestamptz NOT NULL, last_viewers integer NOT NULL,
  min_at timestamptz NOT NULL, min_viewers integer NOT NULL,
  max_at timestamptz NOT NULL, max_viewers integer NOT NULL,
  sample_count integer NOT NULL CHECK(sample_count >= 4),
  viewer_sum bigint NOT NULL CHECK(viewer_sum >= 0),
  PRIMARY KEY(stream_id,bucket_start),
  CHECK(first_at >= bucket_start AND last_at < bucket_start+interval '5 minutes' AND first_at <= last_at),
  CHECK(min_at BETWEEN first_at AND last_at AND max_at BETWEEN first_at AND last_at),
  CHECK(min_viewers >= 0 AND max_viewers >= min_viewers AND first_viewers BETWEEN min_viewers AND max_viewers
    AND last_viewers BETWEEN min_viewers AND max_viewers),
  CHECK(viewer_sum >= min_viewers::bigint*sample_count AND viewer_sum <= max_viewers::bigint*sample_count),
  CHECK(extract(epoch FROM bucket_start)::bigint % 300 = 0)
);
CREATE TABLE IF NOT EXISTS public.viewer_retention_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  last_stream_id uuid,
  last_bucket_start timestamptz,
  enabled boolean NOT NULL DEFAULT false
);
ALTER TABLE public.viewer_retention_state ADD COLUMN IF NOT EXISTS last_bucket_start timestamptz;
INSERT INTO public.viewer_retention_state(singleton) VALUES(true) ON CONFLICT DO NOTHING;
ALTER TABLE public.stream_viewer_rollup ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.viewer_retention_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stream_viewer_rollup,public.viewer_retention_state FROM PUBLIC,anon,authenticated,service_role;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='grok_second_pass') THEN
    REVOKE ALL ON public.stream_viewer_rollup,public.viewer_retention_state FROM grok_second_pass;
  END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='subtitle_runner') THEN
    REVOKE ALL ON public.stream_viewer_rollup,public.viewer_retention_state FROM subtitle_runner;
  END IF;
END $$;

-- One stream/short transaction. Caller sets SET LOCAL statement_timeout='8s'
-- before invoking. No HTTP or payload export inside the transaction.
CREATE OR REPLACE FUNCTION public.maintain_viewer_snapshots(
  row_limit integer DEFAULT 6000, retention_days integer DEFAULT 180,
  target_stream uuid DEFAULT NULL, allow_conversion boolean DEFAULT true
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp
SET lock_timeout='500ms' AS $$
DECLARE
  cursor_id uuid; cursor_bucket timestamptz; selected_id uuid; active boolean;
  picked_count integer := 0; picked_end timestamptz; complete_end timestamptz;
  cutoff timestamptz := now()-interval '30 days';
  expiry timestamptz;
  remaining integer; removed_raw integer := 0; removed_rollups integer := 0;
  rolled integer := 0; expected integer := 0; buckets integer := 0;
BEGIN
  IF row_limit IS NULL OR retention_days IS NULL OR row_limit NOT BETWEEN 1 AND 6000 OR retention_days NOT BETWEEN 31 AND 180 THEN
    RAISE EXCEPTION 'invalid viewer maintenance bound';
  END IF;
  SELECT last_stream_id,last_bucket_start,enabled INTO cursor_id,cursor_bucket,active FROM public.viewer_retention_state WHERE singleton FOR UPDATE;
  active := coalesce(active,false) AND coalesce(allow_conversion,false);
  IF active AND (SELECT sum(pg_database_size(oid)) FROM pg_database WHERE has_database_privilege(datname,'CONNECT')) >= 459000000 THEN
    RAISE EXCEPTION 'viewer maintenance database admission bound';
  END IF;
  expiry := now()-retention_days*interval '1 day';
  selected_id := target_stream;
  IF selected_id IS NULL THEN
    SELECT stream_id INTO selected_id FROM (
      (SELECT stream_id FROM public.stream_viewer_snapshot
        WHERE (cursor_id IS NULL OR stream_id>cursor_id OR (stream_id=cursor_id AND cursor_bucket IS NOT NULL))
          AND sampled_at<CASE WHEN active THEN cutoff ELSE expiry END ORDER BY stream_id LIMIT 1)
      UNION ALL
      (SELECT stream_id FROM public.stream_viewer_rollup
        WHERE (cursor_id IS NULL OR stream_id>cursor_id) AND bucket_start+interval '5 minutes'<expiry ORDER BY stream_id LIMIT 1)
    ) candidates ORDER BY stream_id LIMIT 1;
    IF selected_id IS NULL THEN
      UPDATE public.viewer_retention_state SET last_stream_id=NULL,last_bucket_start=NULL WHERE singleton;
      RETURN jsonb_build_object('state','cycle_complete');
    END IF;
  END IF;
  WITH expired AS (
    SELECT stream_id,sampled_at FROM public.stream_viewer_snapshot
    WHERE stream_id=selected_id AND sampled_at<expiry ORDER BY sampled_at LIMIT row_limit FOR UPDATE
  ), removed AS (
    DELETE FROM public.stream_viewer_snapshot s USING expired e
    WHERE s.stream_id=e.stream_id AND s.sampled_at=e.sampled_at RETURNING 1
  ) SELECT count(*) INTO removed_raw FROM removed;
  remaining := row_limit-removed_raw;
  WITH expired AS (
    SELECT stream_id,bucket_start FROM public.stream_viewer_rollup
    WHERE stream_id=selected_id AND bucket_start+interval '5 minutes'<expiry
    ORDER BY bucket_start LIMIT remaining FOR UPDATE
  ), removed AS (
    DELETE FROM public.stream_viewer_rollup s USING expired e
    WHERE s.stream_id=e.stream_id AND s.bucket_start=e.bucket_start RETURNING 1
  ) SELECT count(*) INTO removed_rollups FROM removed;
  remaining := remaining-removed_rollups;
  IF active AND remaining>0 THEN
    WITH picked AS MATERIALIZED (
      SELECT stream_id,sampled_at,viewers,
        to_timestamp(floor(extract(epoch FROM sampled_at)/300)*300) AS bucket_start
      FROM public.stream_viewer_snapshot WHERE stream_id=selected_id
        AND sampled_at>=expiry
        AND (target_stream IS NOT NULL OR selected_id IS DISTINCT FROM cursor_id OR cursor_bucket IS NULL
          OR sampled_at>=cursor_bucket+interval '5 minutes')
        AND sampled_at<date_bin(interval '5 minutes',cutoff,'2000-01-01'::timestamptz)
      ORDER BY sampled_at LIMIT remaining FOR UPDATE
    ), complete AS MATERIALIZED (
      -- If bounded selection cuts through a bucket, leave that whole bucket.
      SELECT * FROM picked WHERE (SELECT count(*) FROM picked)<remaining
        OR bucket_start<(SELECT max(bucket_start) FROM picked)
    ), grouped AS MATERIALIZED (
      SELECT stream_id,bucket_start,min(sampled_at) AS first_at,max(sampled_at) AS last_at,
        (array_agg(viewers ORDER BY sampled_at))[1] AS first_viewers,
        (array_agg(viewers ORDER BY sampled_at DESC))[1] AS last_viewers,
        (array_agg(sampled_at ORDER BY viewers,sampled_at))[1] AS min_at,
        (array_agg(sampled_at ORDER BY viewers DESC,sampled_at))[1] AS max_at,
        min(viewers) AS min_viewers,max(viewers) AS max_viewers,
        count(*)::int AS sample_count,sum(viewers)::bigint AS viewer_sum
      FROM complete GROUP BY stream_id,bucket_start
    ), old AS MATERIALIZED (
      SELECT r.* FROM public.stream_viewer_rollup r JOIN grouped g USING(stream_id,bucket_start) FOR UPDATE OF r
    ), expected_rows AS MATERIALIZED (
      SELECT g.stream_id,g.bucket_start,
        least(g.first_at,o.first_at) AS first_at,
        CASE WHEN o.first_at<g.first_at THEN o.first_viewers ELSE g.first_viewers END AS first_viewers,
        greatest(g.last_at,o.last_at) AS last_at,
        CASE WHEN o.last_at>g.last_at THEN o.last_viewers ELSE g.last_viewers END AS last_viewers,
        CASE WHEN o.min_viewers<g.min_viewers OR (o.min_viewers=g.min_viewers AND o.min_at<g.min_at) THEN o.min_at ELSE g.min_at END AS min_at,
        least(g.min_viewers,o.min_viewers) AS min_viewers,
        CASE WHEN o.max_viewers>g.max_viewers OR (o.max_viewers=g.max_viewers AND o.max_at<g.max_at) THEN o.max_at ELSE g.max_at END AS max_at,
        greatest(g.max_viewers,o.max_viewers) AS max_viewers,
        g.sample_count+coalesce(o.sample_count,0) AS sample_count,
        g.viewer_sum+coalesce(o.viewer_sum,0) AS viewer_sum,
        g.sample_count AS added
      FROM grouped g LEFT JOIN old o USING(stream_id,bucket_start)
      WHERE g.sample_count>=4 OR o.stream_id IS NOT NULL
    ), written AS (
      INSERT INTO public.stream_viewer_rollup AS r
        (stream_id,bucket_start,first_at,first_viewers,last_at,last_viewers,min_at,min_viewers,max_at,max_viewers,sample_count,viewer_sum)
      SELECT stream_id,bucket_start,first_at,first_viewers,last_at,last_viewers,min_at,min_viewers,max_at,max_viewers,sample_count,viewer_sum FROM expected_rows
      ON CONFLICT(stream_id,bucket_start) DO UPDATE SET
        first_at=EXCLUDED.first_at,first_viewers=EXCLUDED.first_viewers,last_at=EXCLUDED.last_at,last_viewers=EXCLUDED.last_viewers,
        min_at=EXCLUDED.min_at,min_viewers=EXCLUDED.min_viewers,max_at=EXCLUDED.max_at,max_viewers=EXCLUDED.max_viewers,
        sample_count=EXCLUDED.sample_count,viewer_sum=EXCLUDED.viewer_sum
      RETURNING *
    ), verified AS MATERIALIZED (
      SELECT w.stream_id,w.bucket_start FROM written w JOIN expected_rows e USING(stream_id,bucket_start)
      WHERE to_jsonb(w) = to_jsonb(e)-'added'
    ), deleted AS (
      DELETE FROM public.stream_viewer_snapshot s USING complete p,verified v
      WHERE s.stream_id=p.stream_id AND s.sampled_at=p.sampled_at
        AND p.stream_id=v.stream_id AND p.bucket_start=v.bucket_start RETURNING 1
    ) SELECT (SELECT count(*) FROM deleted),coalesce(sum(added),0),(SELECT count(*) FROM verified),
      (SELECT count(*) FROM picked),(SELECT max(bucket_start) FROM picked),(SELECT max(bucket_start) FROM complete)
      INTO rolled,expected,buckets,picked_count,picked_end,complete_end FROM expected_rows;
    -- Persist inspected complete buckets, including sparse rows intentionally
    -- retained. A later cursor cycle revisits newly arrived historical samples.
    IF rolled<>expected THEN RAISE EXCEPTION 'viewer rollup postcondition failed'; END IF;
  END IF;
  IF target_stream IS NULL THEN
    UPDATE public.viewer_retention_state SET last_stream_id=selected_id,
      last_bucket_start=CASE WHEN active AND picked_count=remaining AND remaining>0
        THEN coalesce(complete_end,picked_end) ELSE NULL END WHERE singleton;
  END IF;
  RETURN jsonb_build_object('state','ok','streamId',selected_id,'rolled',rolled,'buckets',buckets,
    'expiredRaw',removed_raw,'expiredRollups',removed_rollups);
END $$;
REVOKE ALL ON FUNCTION public.maintain_viewer_snapshots(integer,integer,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='grok_second_pass') THEN REVOKE ALL ON FUNCTION public.maintain_viewer_snapshots(integer,integer,uuid,boolean) FROM grok_second_pass; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='subtitle_runner') THEN REVOKE ALL ON FUNCTION public.maintain_viewer_snapshots(integer,integer,uuid,boolean) FROM subtitle_runner; END IF;
END $$;
COMMIT;
