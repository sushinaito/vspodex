-- Dedicated news database for /events (binding NEWS_DB). Written only by the
-- news MCP endpoint (cloudflare/news-mcp.ts); read by the /events page.
-- Never apply to APP_DB, the OpenNext tag cache or any other database.
PRAGMA foreign_keys = ON;
CREATE TABLE news_item (
  id TEXT PRIMARY KEY CHECK (id GLOB 'x-[0-9]*' AND length(id) BETWEEN 17 AND 22),
  kind TEXT NOT NULL CHECK (kind IN ('event','collab','merch','campaign','stream','game','announcement','milestone')),
  importance INTEGER NOT NULL CHECK (importance BETWEEN 1 AND 3),
  title TEXT NOT NULL CHECK (json_valid(title) AND length(title) <= 1400),
  summary TEXT NOT NULL CHECK (json_valid(summary) AND length(summary) <= 4400),
  members TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(members) AND length(members) <= 1200),
  -- UTC 'YYYY-MM-DDTHH:MM:SSZ'. A strftime round-trip, not a GLOB: D1 refuses
  -- LIKE/GLOB patterns over 50 bytes at run time. strftime() is NULL for a
  -- malformed value, and a NULL CHECK passes, so the round-trip is IS-compared.
  starts_at TEXT CHECK (starts_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%SZ', starts_at) IS starts_at),
  ends_at TEXT CHECK (ends_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%SZ', ends_at) IS ends_at),
  image_url TEXT CHECK (image_url IS NULL OR (length(image_url) <= 300 AND image_url GLOB 'https://pbs.twimg.com/*')),
  -- A stream the post names ('youtube:<video id>' or 'twitch:<video id>'); the page links to it.
  stream_ref TEXT CHECK (stream_ref IS NULL OR ((stream_ref GLOB 'youtube:*' OR stream_ref GLOB 'twitch:*') AND length(stream_ref) <= 40)),
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','withdrawn')),
  withdraw_reason TEXT CHECK (withdraw_reason IS NULL OR length(withdraw_reason) <= 200),
  -- Newest source post: the page orders by it, so a follow-up post bumps the item.
  last_posted_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Optimistic concurrency: every update must set the next revision (see the
  -- trigger below), so a writer that merged against an older read fails.
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at >= starts_at)
) WITHOUT ROWID;
-- The page reads three index ranges (recent posts, upcoming starts, open
-- windows), so expired history is never scanned; news_context lists every
-- status newest first.
CREATE INDEX news_item_feed ON news_item(status, last_posted_at);
CREATE INDEX news_item_ends ON news_item(status, ends_at);
CREATE INDEX news_item_starts ON news_item(status, starts_at);
CREATE INDEX news_item_recent ON news_item(last_posted_at);
CREATE TABLE news_source (
  status_id TEXT PRIMARY KEY CHECK (status_id GLOB '[0-9]*' AND length(status_id) BETWEEN 15 AND 20),
  item_id TEXT NOT NULL REFERENCES news_item(id) ON DELETE CASCADE,
  handle TEXT NOT NULL CHECK (length(handle) BETWEEN 1 AND 15),
  posted_at TEXT NOT NULL,
  official INTEGER NOT NULL CHECK (official IN (0,1))
) WITHOUT ROWID;
CREATE INDEX news_source_item ON news_source(item_id, posted_at);
-- These abort the whole write batch (budget charges included), so a publish
-- that read stale state rolls back instead of committing it.
CREATE TRIGGER news_item_revision BEFORE UPDATE ON news_item
WHEN NEW.revision IS NOT OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'news_item revision conflict'); END;
CREATE TRIGGER news_source_published BEFORE INSERT ON news_source
WHEN (SELECT status FROM news_item WHERE id = NEW.item_id) IS NOT 'published'
BEGIN SELECT RAISE(ABORT, 'news_source item not published'); END;
CREATE TRIGGER news_source_cap BEFORE INSERT ON news_source
WHEN (SELECT count(*) FROM news_source WHERE item_id = NEW.item_id) >= 16
BEGIN SELECT RAISE(ABORT, 'news_source cap'); END;
-- Write admission per JST hour and day ('h:2026-10-08T21', 'd:2026-10-08',
-- 'w:2026-10-08' for withdrawals). The caps live in the CHECK, so an
-- over-budget write fails its whole batch atomically. Old periods are pruned.
CREATE TABLE news_budget (
  period TEXT PRIMARY KEY CHECK (length(period) BETWEEN 10 AND 16),
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0 AND used <= CASE substr(period, 1, 2)
    WHEN 'h:' THEN 6 WHEN 'd:' THEN 24 WHEN 'w:' THEN 10 ELSE 0 END)
) WITHOUT ROWID;
