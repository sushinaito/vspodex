-- Separate backend-only credential for the Render correction MCP endpoint.
-- Never install this password on Grok's shared computer. No Cursor role changes.
-- Apply once with psql; set the LOGIN password separately through secret input.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='1s';
SET LOCAL statement_timeout='10s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='grok_bot_corrections') THEN
    RAISE EXCEPTION 'Role already exists: inspect it instead of resetting grants/password';
  END IF;
  CREATE ROLE grok_bot_corrections LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
    NOCREATEROLE NOREPLICATION BYPASSRLS CONNECTION LIMIT 2;
END $$;
ALTER ROLE grok_bot_corrections SET statement_timeout='3s';
ALTER ROLE grok_bot_corrections SET lock_timeout='500ms';
ALTER ROLE grok_bot_corrections SET idle_in_transaction_session_timeout='5s';
GRANT USAGE ON SCHEMA public TO grok_bot_corrections;
GRANT SELECT ON public.stream,public.channel,public.stream_classification,
  public.stream_collaborator,public.external_streamer,public.stream_event,
  public.stream_event_stream TO grok_bot_corrections;
GRANT UPDATE (stream_type,game_canonical,resolved_topic_slug,raw_json)
  ON public.stream_classification TO grok_bot_corrections;
GRANT UPDATE (review_status,matched_channel_id,external_streamer_id)
  ON public.stream_collaborator TO grok_bot_corrections;
GRANT INSERT (stream_id,raw_name,matched_channel_id,external_streamer_id,
  confidence,review_status,source) ON public.stream_collaborator TO grok_bot_corrections;
GRANT INSERT (id,slug,title,event_tag,detection_method,starts_at,ends_at)
  ON public.stream_event TO grok_bot_corrections;
GRANT INSERT,UPDATE,DELETE ON public.stream_event_stream TO grok_bot_corrections;
GRANT EXECUTE ON FUNCTION public.review_create_stream_event(jsonb,jsonb) TO grok_bot_corrections;
GRANT SELECT (id,external_streamer_id,platform,platform_video_id,status,
  actual_start_at,actual_end_at,expires_at,last_polled_at,updated_at)
  ON public.external_stream TO grok_bot_corrections;
GRANT INSERT (external_streamer_id,platform,platform_video_id,title,thumbnail_url,
  status,actual_start_at,actual_end_at,detected_via_stream_id,expires_at,last_polled_at)
  ON public.external_stream TO grok_bot_corrections;
GRANT UPDATE (status,actual_start_at,actual_end_at,expires_at,last_polled_at,updated_at)
  ON public.external_stream TO grok_bot_corrections;
COMMIT;
