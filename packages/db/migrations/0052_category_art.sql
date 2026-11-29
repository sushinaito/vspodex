-- 0052: category_art — Twitch box art for the /category directory wall.
--
-- One row per distinct classifier game name (`game_key` =
-- lower(trim(game_canonical))). Written by the worker's daily
-- `refresh-category-art` job (apps/worker/src/cli/refresh-category-art.ts),
-- read by apps/web/lib/streams/category-directory.ts. Misses are stored too
-- (`source = 'none'`, NULL url) so a name Twitch doesn't know is not looked up
-- again every night; the job re-checks misses after 30 days.
--
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS category_art (
  game_key        text        PRIMARY KEY,
  twitch_game_id  text,
  matched_name    text,
  -- Twitch's URL template, e.g. https://static-cdn.jtvnw.net/ttv-boxart/511224-{width}x{height}.jpg
  box_art_url     text,
  -- 'twitch-exact' | 'twitch-search' | 'none'
  source          text        NOT NULL,
  checked_at      timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

-- Deny-all RLS posture like every other table (0030): both apps read and
-- write this on the direct `postgres` connection, which bypasses RLS; the
-- PostgREST roles get nothing. 0049's default-privilege revoke covers the
-- grants, but name the roles here too so the posture does not depend on
-- migration order.
ALTER TABLE public.category_art ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE public.category_art FROM PUBLIC, anon, authenticated;
