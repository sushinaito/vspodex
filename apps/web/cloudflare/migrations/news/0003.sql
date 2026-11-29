-- Store page reads (cloudflare/news-mcp.ts, 2026-10-09). The store sometimes
-- refuses the Worker's lookup, which leaves an item without its image. A
-- publish that writes nothing else, or news_retry_image, reads a page again
-- only an hour after its first failed read, then two and four hours after the
-- next ones, and never after four failures in a row or once the page answered.
--
-- One row per store page, whatever item links it, so a publish that moves to
-- another item on a conflict retry keeps the page's history. read_id names the
-- last read, recorded in the same batch that charges it to news_call_budget:
-- no read goes unrecorded or uncharged, and a guarded read claims the row by
-- the read_id it saw. failures counts the reads since the page last answered;
-- a read counts as failed until it answers. image is a preview image a read
-- found, kept until an item stores it so a later write needs no other read
-- when the write that should have stored it fails; later reads, failed or
-- without an image, never drop it, and only an item's refusal does
-- (news_item's own CHECK decides what an item may show). Apply before the
-- code that reads it.
CREATE TABLE news_link_check (
  link_url TEXT PRIMARY KEY CHECK (length(link_url) <= 300 AND link_url GLOB 'https://store.vspo.jp/*'),
  read_id TEXT NOT NULL CHECK (length(read_id) = 36),
  checked_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%SZ', checked_at) IS checked_at),
  failures INTEGER NOT NULL CHECK (failures BETWEEN 0 AND 99),
  image TEXT CHECK (image IS NULL OR (length(image) <= 400 AND image GLOB 'https://store.vspo.jp/cdn/shop/*'))
) WITHOUT ROWID;
