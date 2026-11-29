-- M10: Stream-level topic / game classification.
--
-- Two new columns on `stream`:
--
--   topic_slug    — our normalized slug (apex / valorant / splatoon / sf6 /
--                   minecraft / rainbow-six / karaoke / ...). Plain text, not
--                   an enum, so adding new slugs is a code-only change.
--                   Populated at ingest time by `classifyTopic` in
--                   packages/db/src/topic.ts.
--
--   game_name_raw — upstream Twitch game category (e.g. "Stardew Valley",
--                   "Just Chatting"). Useful to display on stream cards even
--                   when the game doesn't map to one of our filter slugs.
--                   YouTube does not provide a comparable signal, so this is
--                   always null for YouTube rows.
--
-- The backfill below re-applies the title-regex rules that previously lived
-- in apps/web/lib/streams/queries.ts:gameMatchPattern, so the partial index
-- is populated for existing rows the moment this migration runs. New rows
-- get classified at ingest time by classifyTopic instead.
--
-- The partial index mirrors the shape of stream_status_idx (added in 0006):
-- only rows that are visible AND classified, which is exactly the set the
-- filter UI queries.

ALTER TABLE stream
  ADD COLUMN IF NOT EXISTS topic_slug    text,
  ADD COLUMN IF NOT EXISTS game_name_raw text;
--> statement-breakpoint
UPDATE stream SET topic_slug = 'apex'
  WHERE topic_slug IS NULL AND title ~* '\yAPEX\y|エーペックス';
--> statement-breakpoint
UPDATE stream SET topic_slug = 'valorant'
  WHERE topic_slug IS NULL AND title ~* '\yVALORANT\y|\yVALO\y|ヴァロラント|ヴァロ';
--> statement-breakpoint
UPDATE stream SET topic_slug = 'splatoon'
  WHERE topic_slug IS NULL AND title ~* 'スプラ(?!イト)|Splatoon|SPLATOON';
--> statement-breakpoint
UPDATE stream SET topic_slug = 'sf6'
  WHERE topic_slug IS NULL AND title ~* '\ySF6\y|スト6|ストリートファイター';
--> statement-breakpoint
UPDATE stream SET topic_slug = 'minecraft'
  WHERE topic_slug IS NULL AND title ~* 'マイクラ|Minecraft|MINECRAFT';
--> statement-breakpoint
UPDATE stream SET topic_slug = 'rainbow-six'
  WHERE topic_slug IS NULL AND title ~* '\yR6S?\y|レインボーシックス';
--> statement-breakpoint
UPDATE stream SET topic_slug = 'karaoke'
  WHERE topic_slug IS NULL AND title ~* '歌|歌枠|カラオケ|karaoke|うた枠';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS stream_topic_slug_idx
  ON stream (topic_slug)
  WHERE is_hidden = false AND topic_slug IS NOT NULL;
