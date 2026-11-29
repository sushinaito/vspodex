-- Linked store pages (cloudflare/news-mcp.ts, 2026-10-09): the store.vspo.jp
-- page a post links to, and that page's preview image on the store's image
-- CDN, the one linked host the page's CSP admits. /events shows the linked
-- image ahead of the post's own media. Apply before the code that reads them.
--
-- The hourly write cap is gone: the writer no longer charges 'h:' periods, so
-- the 'h:' clause in 0001's news_budget CHECK is inert. The day cap stays.
ALTER TABLE news_item ADD COLUMN link_url TEXT CHECK (link_url IS NULL OR (length(link_url) <= 300 AND link_url GLOB 'https://store.vspo.jp/*'));
-- The image must stay on the CDN path once normalized: no dot segments ("/./",
-- "/../", or one ending the path), and nothing percent-encoded that could make one.
-- Dots inside a file name ("product..png") are not segments; the writer's
-- parser applies the same rule, and compares the parsed path besides.
ALTER TABLE news_item ADD COLUMN link_image_url TEXT CHECK (link_image_url IS NULL OR (length(link_image_url) <= 400
  AND link_image_url GLOB 'https://store.vspo.jp/cdn/shop/*' AND link_image_url NOT GLOB '*%2[EeFf]*'
  AND link_image_url NOT GLOB '*/.[/?]*' AND link_image_url NOT GLOB '*/..[/?]*'
  AND link_image_url NOT GLOB '*/.' AND link_image_url NOT GLOB '*/..'));
-- Gemini wording review (2026-10-09): the SHA-256 of the wording the routine
-- last sent, which Gemini reviewed into the stored title and summary, so the
-- same text is not reviewed or written again.
ALTER TABLE news_item ADD COLUMN wording_hash TEXT CHECK (wording_hash IS NULL OR length(wording_hash) = 64);
-- Outbound calls per JST day, each charged before it is sent and kept even if
-- the publish then fails: Gemini reviews (60) and store page lookups (30).
CREATE TABLE news_call_budget (
  kind TEXT NOT NULL CHECK (kind IN ('review', 'store')),
  day TEXT NOT NULL CHECK (length(day) = 10),
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0 AND used <= CASE kind WHEN 'review' THEN 60 WHEN 'store' THEN 30 ELSE 0 END),
  PRIMARY KEY (kind, day)
) WITHOUT ROWID;
