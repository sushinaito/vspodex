-- Sample data for a self-contained local dev environment (Cloud Agent VM).
--
-- Lets the web app render real content (home feed, channels, watch)
-- without a real Supabase project or any external API keys. NOT production
-- data. Applied by scripts/dev/local-db.sh only when the `channel` table is
-- empty, so it never clobbers a database you have populated yourself.
--
-- The video ids are synthetic (`live_sora_001` etc.), so YouTube/Twitch embeds
-- on the watch page won't resolve — everything that reads Postgres does.

INSERT INTO channel (id, slug, display_name, primary_platform, review_status, is_active, generation, avatar_url) VALUES
  ('11111111-1111-1111-1111-111111111111','tokino-sora','ときのそら','youtube','approved',true,'gen0','https://yt3.googleusercontent.com/ytc/sora.jpg'),
  ('22222222-2222-2222-2222-222222222222','sakura-miko','さくらみこ','youtube','approved',true,'gen0','https://yt3.googleusercontent.com/ytc/miko.jpg'),
  ('33333333-3333-3333-3333-333333333333','shibuya-hal','渋谷ハル','twitch','approved',true,'neostage','https://static-cdn.jtvnw.net/hal.jpg')
ON CONFLICT (id) DO NOTHING;

INSERT INTO channel_platform_link (channel_id, platform, platform_channel_id, platform_handle) VALUES
  ('11111111-1111-1111-1111-111111111111','youtube','UCp6993wxpyDPHUpavwDFqgg','@TokinoSora'),
  ('22222222-2222-2222-2222-222222222222','youtube','UC-hM6YJuNYVAmUWxeIr9FeA','@SakuraMiko'),
  ('33333333-3333-3333-3333-333333333333','twitch','shibuyahal','shibuyahal')
ON CONFLICT (platform, platform_channel_id) DO NOTHING;

-- Live now
INSERT INTO stream (channel_id, platform, platform_video_id, title, status, actual_start_at, concurrent_viewers, thumbnail_url) VALUES
  ('11111111-1111-1111-1111-111111111111','youtube','live_sora_001','【歌枠】Sunday Night Singing 🎤 SONGS','live', now() - interval '42 minutes', 8421, 'https://i.ytimg.com/vi/live_sora_001/maxresdefault.jpg'),
  ('33333333-3333-3333-3333-333333333333','twitch','live_hal_001','APEX ランクマ カスタム主催','live', now() - interval '2 hours', 15230, 'https://static-cdn.jtvnw.net/hal_live.jpg')
ON CONFLICT (platform, platform_video_id) DO NOTHING;

-- Scheduled
INSERT INTO stream (channel_id, platform, platform_video_id, title, status, scheduled_start_at, thumbnail_url) VALUES
  ('22222222-2222-2222-2222-222222222222','youtube','sched_miko_001','【朝活】おはようございますにゃ！','scheduled', now() + interval '3 hours', 'https://i.ytimg.com/vi/sched_miko_001/maxresdefault.jpg')
ON CONFLICT (platform, platform_video_id) DO NOTHING;

-- Ended (with archive)
INSERT INTO stream (channel_id, platform, platform_video_id, title, status, actual_start_at, actual_end_at, has_archive, thumbnail_url) VALUES
  ('11111111-1111-1111-1111-111111111111','youtube','ended_sora_001','【雑談】今週のふりかえり','ended', now() - interval '1 day', now() - interval '22 hours', true, 'https://i.ytimg.com/vi/ended_sora_001/maxresdefault.jpg')
ON CONFLICT (platform, platform_video_id) DO NOTHING;
