INSERT INTO auth.users (id) VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
INSERT INTO user_profile (id, supabase_user_id, username, display_name)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'recovery-fixture', 'Recovery fixture');
INSERT INTO user_playlist (id, user_id, playlist_type, name)
VALUES ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'stream', 'Recovery playlist');
INSERT INTO user_playlist_item (playlist_id, stream_id)
SELECT 'cccccccc-cccc-cccc-cccc-cccccccccccc', id FROM stream WHERE platform_video_id='ended_sora_001';
INSERT INTO stream_watch_progress (user_id, stream_id, position_seconds, max_position_seconds, duration_seconds)
SELECT 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', id, 120, 180, 7200 FROM stream WHERE platform_video_id='ended_sora_001';
INSERT INTO subtitle_track (platform, platform_video_id, target_lang, source_lang, model, cues)
VALUES ('youtube', 'ended_sora_001', 'zh-Hant', 'ja', 'fixture', '[{"startMs":0,"endMs":1000,"text":"復原測試"}]');
INSERT INTO subtitle_cue_feedback (user_id, platform, platform_video_id, target_lang, track_revision, source_lang, model, cue_start_ms, cue_end_ms, source_text, translated_text, reason)
SELECT 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', platform, platform_video_id, target_lang, revision, source_lang, model, 0, 1000, '復元テスト', '復原測試', 'translation' FROM subtitle_track;
INSERT INTO user_feedback (user_id, category, body)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'other', 'Recovery fixture feedback');
INSERT INTO listening_event (user_id, track_key)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ended_sora_001+0');
-- Local synthetic coverage for every current direct account child.
INSERT INTO user_role_assignment (user_id, role)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'admin');
INSERT INTO user_favorite (user_id, channel_id)
SELECT 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', id FROM channel LIMIT 1;
INSERT INTO user_music_preference (user_id)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
INSERT INTO stream_note (user_id, stream_id, body)
SELECT 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', id, 'Recovery note' FROM stream WHERE platform_video_id='ended_sora_001';
INSERT INTO clip_channel (id, platform_channel_id, display_name)
VALUES ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'recovery-clipper', 'Recovery clipper');
INSERT INTO clip_video (id, clip_channel_id, platform_video_id, title)
VALUES ('ffffffff-ffff-ffff-ffff-ffffffffffff', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'recovery-clip', 'Recovery clip');
INSERT INTO user_clip_favorite (user_id, clip_video_id)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ffffffff-ffff-ffff-ffff-ffffffffffff');
INSERT INTO user_clip_block (user_id, clip_video_id)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'ffffffff-ffff-ffff-ffff-ffffffffffff');
INSERT INTO user_clip_channel_block (user_id, clip_channel_id)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee');

-- A second account exercises isolation during the deletion rehearsal.
INSERT INTO auth.users(id) VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2');
INSERT INTO user_profile(id,supabase_user_id,username,display_name)
VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2','bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2','recovery-other','Other account');
DO $$
DECLARE t text; cols text; expressions text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_role_assignment','user_favorite','user_music_preference','stream_note',
    'stream_watch_progress','subtitle_cue_feedback','user_feedback','listening_event',
    'user_clip_favorite','user_clip_block','user_clip_channel_block'] LOOP
    SELECT string_agg(quote_ident(attname),',' ORDER BY attnum),
      string_agg(CASE WHEN attname='user_id' THEN quote_literal('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2')||'::uuid'
        ELSE quote_ident(attname) END,',' ORDER BY attnum)
    INTO cols,expressions FROM pg_attribute
    WHERE attrelid=('public.'||t)::regclass AND attnum>0 AND NOT attisdropped AND attname<>'id';
    EXECUTE format('INSERT INTO public.%I (%s) SELECT %s FROM public.%I WHERE user_id=$1',t,cols,expressions,t)
      USING 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid;
  END LOOP;
END $$;
INSERT INTO user_playlist (id,user_id,playlist_type,name)
VALUES ('cccccccc-cccc-cccc-cccc-ccccccccccc2','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2','stream','Other playlist');
INSERT INTO user_playlist_item(playlist_id,stream_id)
SELECT 'cccccccc-cccc-cccc-cccc-ccccccccccc2', id FROM stream WHERE platform_video_id='ended_sora_001';
