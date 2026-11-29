-- Local subtitle discovery only: no collaborator payloads or new table grants.
BEGIN;
CREATE OR REPLACE FUNCTION subtitle_runner_api.is_solo_stream(video_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.stream s
    WHERE s.platform = 'youtube' AND s.platform_video_id = video_id
      AND NOT s.is_hidden AND NOT s.is_members_only
      AND NOT EXISTS (
        SELECT 1 FROM public.stream_collaborator co
        WHERE co.stream_id = s.id
          AND co.review_status IN ('approved', 'pending')
          AND co.matched_channel_id IS DISTINCT FROM s.channel_id
          AND (co.external_streamer_id IS NULL OR EXISTS (
            SELECT 1 FROM public.external_streamer ex
            WHERE ex.id = co.external_streamer_id AND ex.review_status <> 'rejected'
          ))
      )
  );
$$;
REVOKE ALL ON FUNCTION subtitle_runner_api.is_solo_stream(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION subtitle_runner_api.is_solo_stream(text) TO subtitle_runner;
COMMIT;
