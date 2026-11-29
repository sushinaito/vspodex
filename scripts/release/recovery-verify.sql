DO $$
DECLARE t text; r text; n integer; account_tables text[] := ARRAY[
  'user_role_assignment','user_favorite','user_music_preference','stream_note','stream_watch_progress',
  'subtitle_cue_feedback','user_feedback','listening_event','user_clip_favorite','user_clip_block',
  'user_clip_channel_block','user_playlist'];
BEGIN
  IF (SELECT count(*) FROM user_playlist_item i JOIN user_playlist p ON p.id=i.playlist_id JOIN user_profile u ON u.id=p.user_id WHERE u.username='recovery-fixture') <> 1 THEN
    RAISE EXCEPTION 'playlist relationships were not recovered';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM stream_watch_progress WHERE position_seconds=120 AND max_position_seconds=180 AND duration_seconds=7200) THEN
    RAISE EXCEPTION 'watch progress was not recovered';
  END IF;
  IF (SELECT count(*) FROM subtitle_cue_feedback f JOIN subtitle_track t ON t.revision=f.track_revision WHERE t.cues->0->>'text'='復原測試') <> 2 THEN
    RAISE EXCEPTION 'subtitle revision/payload was not recovered';
  END IF;
  IF (SELECT count(*) FROM user_feedback WHERE body='Recovery fixture feedback') <> 2 THEN
    RAISE EXCEPTION 'user feedback was not recovered';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND NOT rowsecurity) THEN
    RAISE EXCEPTION 'public table without RLS';
  END IF;
  FOREACH t IN ARRAY ARRAY['user_profile','user_playlist','user_playlist_item','stream_watch_progress','subtitle_cue_feedback','user_feedback','listening_event','note_storage_budget'] LOOP
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF has_table_privilege(r, 'public.'||t, 'SELECT,INSERT,UPDATE,DELETE') THEN
        RAISE EXCEPTION 'unexpected private-table grant: % %', r, t;
      END IF;
    END LOOP;
  END LOOP;
  BEGIN
    UPDATE stream_watch_progress SET position_seconds=-1;
    RAISE EXCEPTION 'negative progress accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE user_playlist_item SET stream_id='dddddddd-dddd-dddd-dddd-dddddddddddd';
    RAISE EXCEPTION 'orphan playlist item accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb')
    OR NOT EXISTS (SELECT 1 FROM listening_event WHERE user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') THEN
    RAISE EXCEPTION 'Auth/listening fixture was not recovered';
  END IF;
  BEGIN
    FOREACH t IN ARRAY account_tables LOOP
      EXECUTE format('SELECT count(*) FROM public.%I WHERE user_id=$1',t)
        INTO n USING 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid;
      IF n <> 1 THEN RAISE EXCEPTION 'missing deletion fixture: %',t; END IF;
    END LOOP;
    DELETE FROM auth.users WHERE id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    IF EXISTS (SELECT 1 FROM user_profile WHERE id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
      OR EXISTS (SELECT 1 FROM listening_event WHERE user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
      OR EXISTS (SELECT 1 FROM user_playlist WHERE user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') THEN
      RAISE EXCEPTION 'account deletion did not cascade';
    END IF;
    FOREACH t IN ARRAY account_tables LOOP
      EXECUTE format('SELECT count(*) FROM public.%I WHERE user_id=$1',t)
        INTO n USING 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid;
      IF n <> 0 THEN RAISE EXCEPTION 'account child survived deletion: %',t; END IF;
      EXECUTE format('SELECT count(*) FROM public.%I WHERE user_id=$1',t)
        INTO n USING 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2'::uuid;
      IF n <> 1 THEN RAISE EXCEPTION 'other account changed: %',t; END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM user_playlist_item WHERE playlist_id='cccccccc-cccc-cccc-cccc-cccccccccccc')
      OR (SELECT count(*) FROM user_playlist_item WHERE playlist_id='cccccccc-cccc-cccc-cccc-ccccccccccc2') <> 1
      OR NOT EXISTS (SELECT 1 FROM clip_video WHERE id='ffffffff-ffff-ffff-ffff-ffffffffffff') THEN
      RAISE EXCEPTION 'playlist descendants or public catalog deletion isolation failed';
    END IF;
    -- Roll back this rehearsal so later hash comparison retains the fixture.
    RAISE EXCEPTION USING ERRCODE = 'Z0001', MESSAGE = 'rollback deletion rehearsal';
  EXCEPTION WHEN SQLSTATE 'Z0001' THEN NULL;
  END;
END $$;
