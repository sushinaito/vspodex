-- Operator cleanup AFTER verified Supabase Admin hard-delete, never instead of
-- it. Run only for one approved deletion request with both captured UUIDs:
-- psql ... -v ON_ERROR_STOP=1 -v auth_user_id=UUID -v profile_id=UUID -f this.sql
-- Missing/invalid UUID variables fail before any DELETE. No email matching.
BEGIN;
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
  IF EXISTS (SELECT 1 FROM auth.users WHERE id=auth_id) THEN
    RAISE EXCEPTION 'Auth identity still exists: complete verified hard-delete first';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_profile u WHERE
    (u.id=profile_id AND u.supabase_user_id<>auth_id)
    OR (u.supabase_user_id=auth_id AND u.id<>profile_id)) THEN
    RAISE EXCEPTION 'Captured profile and Auth IDs do not match';
  END IF;
  -- Bound the legacy cascade before acquiring any deletion locks. A larger
  -- account needs an explicitly budgeted operator procedure, not this script.
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM public.%I WHERE user_id=$1 LIMIT 10001) bounded', t)
      INTO n USING profile_id;
    IF n > 10000 THEN RAISE EXCEPTION 'Account exceeds cleanup batch budget in %',t; END IF;
  END LOOP;
  SELECT count(*) INTO n FROM (
    SELECT 1 FROM public.user_playlist_item i JOIN public.user_playlist p ON p.id=i.playlist_id
    WHERE p.user_id=profile_id LIMIT 10001
  ) bounded;
  IF n > 10000 THEN RAISE EXCEPTION 'Account exceeds playlist-item cleanup budget'; END IF;

  -- Explicit listening cleanup also handles approved historical orphans that
  -- predate NOT VALID FK installation. No physical-byte reservation is refunded.
  DELETE FROM public.listening_event e WHERE e.user_id=profile_id;
  DELETE FROM public.user_profile u WHERE u.id=profile_id AND u.supabase_user_id=auth_id;
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM public.%I WHERE user_id=$1 LIMIT 1) remaining', t)
      INTO n USING profile_id;
    IF n <> 0 THEN RAISE EXCEPTION 'Account child remains in %',t; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.user_profile u WHERE u.id=profile_id OR u.supabase_user_id=auth_id) THEN
    RAISE EXCEPTION 'Account profile still exists';
  END IF;
END $$;
COMMIT;
