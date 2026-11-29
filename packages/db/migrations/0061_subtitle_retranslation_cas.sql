-- Finite GPT-only maintenance publisher. Apply manually after review.
-- 0059's normal publisher and all existing role/table grants stay unchanged.
BEGIN;
CREATE OR REPLACE FUNCTION subtitle_runner_api.retranslate_track(
  video text, expected_revision uuid, payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_track public.subtitle_track%ROWTYPE;
  original_cues jsonb;
  original_source text;
  original_model text;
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
  IF current_track.revision IS DISTINCT FROM expected_revision THEN
    -- Recover an uncertain successful commit without rewriting or accepting a
    -- stale replacement. Matching output alone cannot authorize another CAS.
    IF current_track.cues IS DISTINCT FROM payload THEN
      RAISE EXCEPTION 'subtitle source revision changed';
    END IF;
    SELECT cues, source_lang, model INTO original_cues, original_source, original_model
      FROM public.subtitle_track_revision
      WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant'
        AND revision = expected_revision;
    IF NOT FOUND OR original_source IS DISTINCT FROM 'ja' OR original_model IS DISTINCT FROM 'codex/qwen3-asr' THEN
      RAISE EXCEPTION 'subtitle source revision changed or receipt recovery expired';
    END IF;
    resumed := true;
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
      'cue_count', jsonb_array_length(cues), 'json_bytes', octet_length(cues::text),
      'payload_sha256', encode(sha256(convert_to(cues::text, 'UTF8')), 'hex'),
      'resumed', resumed)
    INTO receipt FROM public.subtitle_track
    WHERE platform = 'youtube' AND platform_video_id = video AND target_lang = 'zh-Hant';
  RETURN receipt;
END $$;
REVOKE ALL ON FUNCTION subtitle_runner_api.retranslate_track(text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subtitle_runner_api.retranslate_track(text, uuid, jsonb) TO subtitle_runner;
COMMIT;
