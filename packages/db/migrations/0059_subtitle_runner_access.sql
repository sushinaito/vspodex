-- STAGED ONLY: apply manually after approval; see docs/runbook-subtitle-access.md.
-- No login/password is activated by this migration. Existing worker paths are unchanged.
BEGIN;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'subtitle_runner') THEN
    CREATE ROLE subtitle_runner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
  ELSE
    -- Do not silently repurpose an existing login or privileged/member role.
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'subtitle_runner'
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
      OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
        WHERE r.rolname = 'subtitle_runner') THEN
      RAISE EXCEPTION 'subtitle_runner has unsafe attributes or membership';
    END IF;
  END IF;
END $$;
-- Reassert this role's explicit public-object ACLs on reapplication, including
-- column grants (table-level REVOKE alone does not clear those).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM subtitle_runner;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM subtitle_runner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM subtitle_runner;
REVOKE ALL ON SCHEMA public FROM subtitle_runner;
DO $$
DECLARE item record;
BEGIN
  FOR item IN SELECT c.relname, string_agg(quote_ident(a.attname), ',') AS columns
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.attnum > 0 AND NOT a.attisdropped GROUP BY c.relname
  LOOP
    EXECUTE format('REVOKE ALL (%s) ON public.%I FROM subtitle_runner', item.columns, item.relname);
  END LOOP;
END $$;
ALTER TABLE public.stream ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stream_classification ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subtitle_track ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subtitle_job_status ENABLE ROW LEVEL SECURITY;

ALTER ROLE subtitle_runner SET statement_timeout = '60s';
ALTER ROLE subtitle_runner SET lock_timeout = '10s';
ALTER ROLE subtitle_runner SET idle_in_transaction_session_timeout = '60s';

CREATE SCHEMA IF NOT EXISTS subtitle_runner_api;
REVOKE ALL ON SCHEMA subtitle_runner_api FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA subtitle_runner_api, public TO subtitle_runner;

-- Only discovery/context columns; no descriptions, classification raw_json,
-- cue payloads, feedback, user tables, webhook credentials, or blanket grants.
GRANT SELECT (id, platform, platform_video_id, channel_id, title, status,
  is_hidden, is_members_only, actual_start_at, actual_end_at)
  ON public.stream TO subtitle_runner;
GRANT SELECT (id, display_name, is_active, country) ON public.channel TO subtitle_runner;
GRANT SELECT (stream_id, stream_type, game_canonical)
  ON public.stream_classification TO subtitle_runner;
GRANT SELECT (platform, platform_video_id, target_lang)
  ON public.subtitle_track TO subtitle_runner;
GRANT SELECT, INSERT, DELETE ON public.subtitle_job_status TO subtitle_runner;
GRANT UPDATE (stage, pct, updated_at) ON public.subtitle_job_status TO subtitle_runner;

DROP POLICY IF EXISTS subtitle_runner_read ON public.stream;
CREATE POLICY subtitle_runner_read ON public.stream FOR SELECT TO subtitle_runner
  USING (platform = 'youtube' AND NOT is_hidden AND NOT is_members_only);
DROP POLICY IF EXISTS subtitle_runner_read ON public.channel;
CREATE POLICY subtitle_runner_read ON public.channel FOR SELECT TO subtitle_runner USING (is_active);
-- Follow the stream visibility boundary even after an existing stream is hidden.
-- Replace the old policies: an additional permissive policy would OR with them.
DROP POLICY IF EXISTS subtitle_runner_read ON public.stream_classification;
CREATE POLICY subtitle_runner_read ON public.stream_classification FOR SELECT TO subtitle_runner
  USING (EXISTS (
    SELECT 1 FROM public.stream AS s
    WHERE s.id = stream_classification.stream_id
      AND s.platform = 'youtube' AND NOT s.is_hidden AND NOT s.is_members_only
  ));
-- stream.platform is the `platform` enum on production; subtitle_track.platform is text.
DROP POLICY IF EXISTS subtitle_runner_read ON public.subtitle_track;
CREATE POLICY subtitle_runner_read ON public.subtitle_track FOR SELECT TO subtitle_runner
  USING (platform = 'youtube' AND target_lang = 'zh-Hant' AND EXISTS (
    SELECT 1 FROM public.stream AS s
    WHERE s.platform::text = subtitle_track.platform
      AND s.platform_video_id = subtitle_track.platform_video_id
      AND NOT s.is_hidden AND NOT s.is_members_only
  ));
DROP POLICY IF EXISTS subtitle_runner_status ON public.subtitle_job_status;
CREATE POLICY subtitle_runner_status ON public.subtitle_job_status TO subtitle_runner
  USING (platform = 'youtube')
  WITH CHECK (platform = 'youtube' AND platform_video_id ~ '^[A-Za-z0-9_-]{11}$'
    AND stage IN ('queued', 'downloading', 'asr', 'translating')
    AND (pct IS NULL OR pct BETWEEN 0 AND 100));

-- This is the only track write capability. Owner is the trusted migration
-- administrator, never the login. Private schema + explicit execute ACL;
-- auth.uid() is inapplicable to this direct Postgres service login.
CREATE OR REPLACE FUNCTION subtitle_runner_api.publish_track(
  video text, source text, model_name text, payload jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  database_bytes bigint;
  current_bytes bigint;
BEGIN
  IF video IS NULL OR video !~ '^[A-Za-z0-9_-]{11}$'
    OR source IS NULL OR source NOT IN ('ja', 'en')
    OR model_name IS NULL OR model_name NOT IN ('codex', 'codex/qwen3-asr')
    OR payload IS NULL OR jsonb_typeof(payload) <> 'array' THEN
    RAISE EXCEPTION 'invalid subtitle publish input';
  END IF;
  IF jsonb_array_length(payload) NOT BETWEEN 1 AND 50000
    OR octet_length(payload::text) > 8388608 THEN
    RAISE EXCEPTION 'subtitle payload exceeds publish bounds';
  END IF;
  IF NOT EXISTS (SELECT FROM public.stream WHERE platform = 'youtube'
    AND platform_video_id = video AND NOT is_hidden AND NOT is_members_only) THEN
    RAISE EXCEPTION 'subtitle stream is unavailable';
  END IF;
  -- Global lock serializes storage projections across different video IDs.
  PERFORM pg_advisory_xact_lock(hashtextextended('subtitle-publish-storage', 0));
  -- Same key as the legacy publisher during the approved cutover window.
  PERFORM pg_advisory_xact_lock(hashtextextended('subtitle-track:youtube:' || video || ':zh-Hant', 0));
  SELECT COALESCE(sum(pg_database_size(datname)), 0)::bigint INTO database_bytes
    FROM pg_database WHERE has_database_privilege(datname, 'CONNECT');
  SELECT COALESCE((SELECT pg_column_size(cues)::bigint FROM public.subtitle_track
    WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant'), 0)
    INTO current_bytes;
  IF database_bytes + current_bytes + octet_length(payload::text) + 1048576 > 460000000 THEN
    RAISE EXCEPTION 'subtitle publish blocked by database-size guard';
  END IF;
  INSERT INTO public.subtitle_track_revision
    (platform, platform_video_id, target_lang, revision, source_lang, model, cues, superseded_at)
    SELECT platform, platform_video_id, target_lang, revision, source_lang, model, cues, now()
    FROM public.subtitle_track
    WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant'
      AND (source_lang IS DISTINCT FROM source OR model IS DISTINCT FROM model_name
        OR cues IS DISTINCT FROM payload)
    ON CONFLICT DO NOTHING;
  INSERT INTO public.subtitle_track
    (platform, platform_video_id, target_lang, source_lang, model, cues, revision, updated_at)
    VALUES ('youtube', video, 'zh-Hant', source, model_name, payload, gen_random_uuid(), now())
    ON CONFLICT (platform, platform_video_id, target_lang) DO UPDATE SET
      source_lang = EXCLUDED.source_lang, model = EXCLUDED.model, cues = EXCLUDED.cues,
      revision = gen_random_uuid(), updated_at = now()
    WHERE subtitle_track.source_lang IS DISTINCT FROM EXCLUDED.source_lang
      OR subtitle_track.model IS DISTINCT FROM EXCLUDED.model
      OR subtitle_track.cues IS DISTINCT FROM EXCLUDED.cues;
  DELETE FROM public.subtitle_track_revision
    WHERE superseded_at < now() - interval '9 days';
END $$;
REVOKE ALL ON FUNCTION subtitle_runner_api.publish_track(text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subtitle_runner_api.publish_track(text, text, text, jsonb)
  TO subtitle_runner;
COMMIT;
