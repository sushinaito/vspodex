-- Expand first. Existing rows/publishers stay inline until the verified offload tool runs.
-- Private object access is through the server; no public bucket or browser grant.
BEGIN;
SET LOCAL lock_timeout = '500ms';
SET LOCAL statement_timeout = '8s';
ALTER TABLE public.subtitle_track
  ADD COLUMN IF NOT EXISTS payload_key text,
  ADD COLUMN IF NOT EXISTS payload_sha256 text,
  ADD COLUMN IF NOT EXISTS payload_bytes integer,
  ADD COLUMN IF NOT EXISTS cue_count integer,
  ALTER COLUMN cues DROP NOT NULL;
ALTER TABLE public.subtitle_track DROP CONSTRAINT IF EXISTS subtitle_track_payload_check;
ALTER TABLE public.subtitle_track ADD CONSTRAINT subtitle_track_payload_check CHECK (
  (cues IS NOT NULL OR payload_key IS NOT NULL)
  AND ((payload_key IS NULL AND payload_sha256 IS NULL AND payload_bytes IS NULL AND cue_count IS NULL)
    OR (payload_key IS NOT NULL AND payload_sha256 IS NOT NULL AND payload_bytes IS NOT NULL AND cue_count IS NOT NULL
      AND payload_sha256 ~ '^[a-f0-9]{64}$' AND payload_key = 'v1/' || payload_sha256 || '.json'
      AND payload_bytes BETWEEN 2 AND 8388608 AND cue_count BETWEEN 1 AND 50000))
);
ALTER TABLE public.subtitle_track_revision
  ADD COLUMN IF NOT EXISTS payload_key text,
  ADD COLUMN IF NOT EXISTS payload_sha256 text,
  ADD COLUMN IF NOT EXISTS payload_bytes integer,
  ADD COLUMN IF NOT EXISTS cue_count integer,
  ALTER COLUMN cues DROP NOT NULL;
ALTER TABLE public.subtitle_track_revision DROP CONSTRAINT IF EXISTS subtitle_track_revision_payload_check;
ALTER TABLE public.subtitle_track_revision ADD CONSTRAINT subtitle_track_revision_payload_check CHECK (
  (cues IS NOT NULL OR payload_key IS NOT NULL)
  AND ((payload_key IS NULL AND payload_sha256 IS NULL AND payload_bytes IS NULL AND cue_count IS NULL)
    OR (payload_key IS NOT NULL AND payload_sha256 IS NOT NULL AND payload_bytes IS NOT NULL AND cue_count IS NOT NULL
      AND payload_sha256 ~ '^[a-f0-9]{64}$' AND payload_key = 'v1/' || payload_sha256 || '.json'
      AND payload_bytes BETWEEN 2 AND 8388608 AND cue_count BETWEEN 1 AND 50000))
);

-- Legacy restricted publisher remains compatible and archives object metadata.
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
  -- A verified object hash gives exact equality without downloading its body.
  IF EXISTS (SELECT FROM public.subtitle_track WHERE platform='youtube' AND platform_video_id=video
    AND target_lang='zh-Hant' AND source_lang=source AND model=model_name
    AND (cues=payload OR (cues IS NULL AND payload_sha256=encode(sha256(convert_to(payload::text,'UTF8')),'hex')))) THEN
    RETURN;
  END IF;
  SELECT COALESCE(sum(pg_database_size(datname)), 0)::bigint INTO database_bytes
    FROM pg_database WHERE has_database_privilege(datname, 'CONNECT');
  SELECT COALESCE((SELECT pg_column_size(cues)::bigint FROM public.subtitle_track
    WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant'), 0)
    INTO current_bytes;
  IF database_bytes + current_bytes + octet_length(payload::text) + 1048576 > 460000000 THEN
    RAISE EXCEPTION 'subtitle publish blocked by database-size guard';
  END IF;
  INSERT INTO public.subtitle_track_revision
    (platform, platform_video_id, target_lang, revision, source_lang, model, cues, payload_key, payload_sha256, payload_bytes, cue_count, superseded_at)
    SELECT platform, platform_video_id, target_lang, revision, source_lang, model, cues, payload_key, payload_sha256, payload_bytes, cue_count, now()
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
      revision = gen_random_uuid(), updated_at = now(),
      payload_key=NULL, payload_sha256=NULL, payload_bytes=NULL, cue_count=NULL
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

-- Optional original source is checked against trusted immutable metadata, not browser text.
CREATE OR REPLACE FUNCTION subtitle_runner_api.retranslate_track(
  video text, expected_revision uuid, payload jsonb, source_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_track public.subtitle_track%ROWTYPE;
  original_cues jsonb;
  original_source text;
  original_model text;
  original_sha text;
  resumed boolean := false;
  receipt jsonb;
BEGIN
  IF video IS NULL OR video !~ '^[A-Za-z0-9_-]{11}$' OR expected_revision IS NULL
    OR payload IS NULL OR jsonb_typeof(payload) <> 'array' THEN
    RAISE EXCEPTION 'invalid subtitle retranslation input';
  END IF;
  IF jsonb_array_length(payload) NOT BETWEEN 1 AND 50000
    OR octet_length(payload::text) > 8388608 THEN
    RAISE EXCEPTION 'subtitle payload exceeds publish bounds';
  END IF;
  -- Same lock order and keys as 0059: the CAS and storage projection occur
  -- inside the publishing transaction, never as a separate client pre-check.
  PERFORM pg_advisory_xact_lock(hashtextextended('subtitle-publish-storage', 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('subtitle-track:youtube:' || video || ':zh-Hant', 0));
  -- Keep visibility/channel state stable through the write as well.
  PERFORM s.id FROM public.stream s JOIN public.channel c ON c.id = s.channel_id
    WHERE s.platform = 'youtube' AND s.platform_video_id = video
      AND s.status = 'ended' AND s.has_archive AND NOT s.is_hidden
      AND NOT s.is_members_only AND c.is_active
      AND s.title NOT LIKE '%メンバー限定%'
      -- Owner's tracked manual exclusion in scripts/local-asr/runner.mjs.
      AND video <> 'NEmUcH4wqX4'
    FOR SHARE OF s, c;
  IF NOT FOUND THEN RAISE EXCEPTION 'subtitle retranslation stream is unavailable'; END IF;
  SELECT * INTO current_track FROM public.subtitle_track
    WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant'
    FOR UPDATE;
  IF NOT FOUND OR current_track.source_lang IS DISTINCT FROM 'ja'
    OR current_track.model IS DISTINCT FROM 'codex/qwen3-asr' THEN
    RAISE EXCEPTION 'subtitle retranslation requires an existing Japanese Qwen track';
  END IF;
  original_cues := current_track.cues;
  original_sha := current_track.payload_sha256;
  IF current_track.revision IS DISTINCT FROM expected_revision THEN
    -- Recover an uncertain successful commit without rewriting or accepting a
    -- stale replacement. Matching output alone cannot authorize another CAS.
    IF current_track.cues IS DISTINCT FROM payload AND (current_track.payload_sha256 IS NULL OR current_track.payload_sha256 <> encode(sha256(convert_to(payload::text,'UTF8')),'hex')) THEN
      RAISE EXCEPTION 'subtitle source revision changed';
    END IF;
    SELECT cues, source_lang, model, payload_sha256 INTO original_cues, original_source, original_model, original_sha
      FROM public.subtitle_track_revision
      WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant'
        AND revision = expected_revision;
    IF NOT FOUND OR original_source IS DISTINCT FROM 'ja' OR original_model IS DISTINCT FROM 'codex/qwen3-asr' THEN
      RAISE EXCEPTION 'subtitle source revision changed or receipt recovery expired';
    END IF;
    resumed := true;
  END IF;
  IF original_cues IS NULL THEN
    IF source_payload IS NULL OR jsonb_typeof(source_payload) <> 'array'
      OR octet_length(source_payload::text) > 8388608 OR original_sha IS NULL
      OR encode(sha256(convert_to(source_payload::text,'UTF8')),'hex') <> original_sha THEN
      RAISE EXCEPTION 'subtitle retranslation requires the exact archived source payload';
    END IF;
    original_cues := source_payload;
  END IF;
  IF jsonb_array_length(payload) <> jsonb_array_length(original_cues)
    OR octet_length(payload::text) > 2 * octet_length(original_cues::text) THEN
    RAISE EXCEPTION 'subtitle retranslation count or two-times source size bound exceeded';
  END IF;
  -- Compare whole objects excluding only Chinese, preserving count, order,
  -- Japanese text, millisecond timing and any future source fields exactly.
  IF EXISTS (SELECT FROM jsonb_array_elements(payload) WITH ORDINALITY p(cue, i)
    JOIN jsonb_array_elements(original_cues) WITH ORDINALITY o(cue, i) USING (i)
    WHERE jsonb_typeof(p.cue) IS DISTINCT FROM 'object'
      OR (p.cue - 'zh') IS DISTINCT FROM (o.cue - 'zh')
      OR jsonb_typeof(p.cue->'zh') IS DISTINCT FROM 'string'
      OR btrim(p.cue->>'zh') = ''
      OR jsonb_typeof(p.cue->'ja') IS DISTINCT FROM 'string'
      OR btrim(p.cue->>'ja') = ''
      OR jsonb_typeof(p.cue->'s') IS DISTINCT FROM 'number'
      OR jsonb_typeof(p.cue->'e') IS DISTINCT FROM 'number') THEN
    RAISE EXCEPTION 'subtitle retranslation must preserve every source cue and contain nonempty translations';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(payload) p(cue)
    WHERE (cue->>'s')::numeric < 0 OR (cue->>'e')::numeric <= (cue->>'s')::numeric
      OR (cue->>'s')::numeric <> trunc((cue->>'s')::numeric)
      OR (cue->>'e')::numeric <> trunc((cue->>'e')::numeric)) THEN
    RAISE EXCEPTION 'subtitle retranslation requires integer millisecond cue times';
  END IF;
  IF NOT resumed THEN
    -- Retains the unchanged 460MB storage projection and 9-day old revisions.
    PERFORM subtitle_runner_api.publish_track(video, 'ja', 'codex/qwen3-asr', payload);
  END IF;
  SELECT jsonb_build_object('revision', revision, 'source_revision', expected_revision,
      'cue_count', coalesce(jsonb_array_length(cues), cue_count), 'json_bytes', coalesce(octet_length(cues::text), payload_bytes),
      'payload_sha256', coalesce(encode(sha256(convert_to(cues::text, 'UTF8')), 'hex'), payload_sha256),
      'resumed', resumed)
    INTO receipt FROM public.subtitle_track
    WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant';
  RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION subtitle_runner_api.retranslate_track(text, uuid, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subtitle_runner_api.retranslate_track(text, uuid, jsonb, jsonb) TO subtitle_runner;

-- Existing three-argument callers keep working for inline sources and fail closed
-- for object sources; the reviewed publisher supplies its already-pinned source.
CREATE OR REPLACE FUNCTION subtitle_runner_api.retranslate_track(video text, expected_revision uuid, payload jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT subtitle_runner_api.retranslate_track(video, expected_revision, payload, NULL::jsonb);
$$;
REVOKE ALL ON FUNCTION subtitle_runner_api.retranslate_track(text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION subtitle_runner_api.retranslate_track(text,uuid,jsonb) TO subtitle_runner;

-- Signed-in cue reports formerly extracted one cue in PostgreSQL. An object
-- read is bigger, so precharge its exact declared bytes against a GLOBAL bound.
CREATE TABLE IF NOT EXISTS public.subtitle_feedback_download_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  day date NOT NULL,
  bytes integer NOT NULL CHECK (bytes BETWEEN 0 AND 8388608)
);
ALTER TABLE public.subtitle_feedback_download_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.subtitle_feedback_download_budget FROM PUBLIC,anon,authenticated,service_role,subtitle_runner;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='grok_second_pass') THEN
    REVOKE ALL ON public.subtitle_feedback_download_budget FROM grok_second_pass;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.reserve_subtitle_feedback_download(requested_bytes integer)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp
SET lock_timeout='500ms' SET statement_timeout='2s' AS $$
DECLARE allowed boolean := false;
BEGIN
  IF requested_bytes IS NULL OR requested_bytes NOT BETWEEN 2 AND 8388608 THEN RETURN false; END IF;
  INSERT INTO public.subtitle_feedback_download_budget(singleton,day,bytes)
    VALUES(true,(now() AT TIME ZONE 'UTC')::date,requested_bytes)
    ON CONFLICT(singleton) DO UPDATE SET day=EXCLUDED.day,
      bytes=(CASE WHEN subtitle_feedback_download_budget.day=EXCLUDED.day THEN subtitle_feedback_download_budget.bytes ELSE 0 END)+EXCLUDED.bytes
    -- A pre-midnight transaction may acquire this row after tomorrow's first
    -- charge. Never rewind the day and discard that already-consumed budget.
    WHERE subtitle_feedback_download_budget.day<=EXCLUDED.day
      AND (CASE WHEN subtitle_feedback_download_budget.day=EXCLUDED.day THEN subtitle_feedback_download_budget.bytes ELSE 0 END)+EXCLUDED.bytes <= 8388608
    RETURNING true INTO allowed;
  RETURN coalesce(allowed,false);
END $$;
REVOKE ALL ON FUNCTION public.reserve_subtitle_feedback_download(integer) FROM PUBLIC,anon,authenticated,service_role,subtitle_runner;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='grok_second_pass') THEN
    REVOKE ALL ON FUNCTION public.reserve_subtitle_feedback_download(integer) FROM grok_second_pass;
  END IF;
END $$;
COMMIT;
