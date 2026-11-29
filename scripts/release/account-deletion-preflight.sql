-- Read-only preflight for ONE verified request, before Auth Admin hard-delete.
-- Supply captured auth_user_id and profile_id UUIDs as psql -v variables.
BEGIN READ ONLY;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
SELECT set_config('tsukimi.delete_auth_id', :'auth_user_id'::uuid::text, true),
       set_config('tsukimi.delete_profile_id', :'profile_id'::uuid::text, true);
DO $$
DECLARE
  auth_id uuid := current_setting('tsukimi.delete_auth_id')::uuid;
  profile_id uuid := current_setting('tsukimi.delete_profile_id')::uuid;
  t text; n integer;
  tables text[] := ARRAY['user_role_assignment','user_favorite','user_music_preference','stream_note',
    'stream_watch_progress','subtitle_cue_feedback','user_feedback','listening_event',
    'user_clip_favorite','user_clip_block','user_clip_channel_block','user_playlist'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_profile u WHERE u.id=profile_id AND u.supabase_user_id=auth_id) THEN
    RAISE EXCEPTION 'Captured Auth/profile pair must be verified before first deletion';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid
    WHERE c.contype='f' AND c.confrelid='public.user_profile'::regclass
      AND NOT (r.relname=ANY(tables))) THEN
    RAISE EXCEPTION 'Account has an unreviewed child table; update the deletion procedure first';
  END IF;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM public.%I WHERE user_id=$1 LIMIT 10001) bounded',t)
      INTO n USING profile_id;
    IF n > 10000 THEN RAISE EXCEPTION 'Account exceeds preflight budget in %',t; END IF;
    RAISE NOTICE '%: % account rows',t,n;
  END LOOP;
  SELECT count(*) INTO n FROM (SELECT 1 FROM public.user_playlist_item i
    JOIN public.user_playlist p ON p.id=i.playlist_id WHERE p.user_id=profile_id LIMIT 10001) bounded;
  IF n > 10000 THEN RAISE EXCEPTION 'Account exceeds playlist-item preflight budget'; END IF;
  RAISE NOTICE 'user_playlist_item: % account rows',n;
END $$;
COMMIT;
