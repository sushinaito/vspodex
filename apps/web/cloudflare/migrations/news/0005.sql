-- Links beyond the store, streams beyond YouTube and Twitch videos (cloudflare/news-mcp.ts,
-- 2026-10-09). A Grok survey of 60 days of VSPO posts on X found official event pages
-- (event.vspo.jp), ticket pages (vspo.zaiko.io), TwitCasting casts, niconico lives and
-- Twitch channels that the page could not link. Hand-applied with wrangler d1 execute
-- --file, staging and production NEWS_DB, before the code that writes the new values.
-- Older code reads and writes the same column names and only narrower values, so it keeps
-- working after this migration.
--
-- news_item.stream_ref also takes the streams the page only links out to:
--   twitcasting:<caster>[/movie/<id>]   a caster's ID may carry a c:, f:, g: or ig: prefix
--   niconico:lv<digits>                 a niconico live broadcast
--   twitch-channel:<login>              a Twitch channel, in lower case
-- news_item.link_url and news_link_check.link_url also take event.vspo.jp and vspo.zaiko.io
-- pages. The page's image comes from that site's own image host, the hosts the page's CSP
-- admits: event.vspo.jp itself, and media.zaiko.io/zaiko/ for vspo.zaiko.io (both measured
-- from a Worker on 2026-10-09). The writer ties each image to its page's host; the columns
-- admit any of the three, with the same dot-segment rules as before.
--
-- SQLite cannot change a column's CHECK. Each of the three news_item columns is added again
-- under a new name with the wider CHECK, copied, dropped and renamed back; their order in the
-- table changes, their names do not. The copy is an UPDATE, so it names the next revision, as
-- the news_item_revision trigger requires of every update: a writer that read a copied row
-- before the migration fails on revision and re-reads, as on any concurrent write. Dropping a
-- column rewrites rows in place without deleting any, so news_source (ON DELETE CASCADE) keeps
-- every row. news_link_check has no references and is rebuilt. wrangler applies the file in
-- one import: if any statement fails, the database returns to its earlier state.
ALTER TABLE news_item ADD COLUMN stream_ref_v5 TEXT CHECK (stream_ref_v5 IS NULL OR (length(stream_ref_v5) <= 80
  AND stream_ref_v5 NOT GLOB '*[^A-Za-z0-9_:/-]*'
  AND (stream_ref_v5 GLOB 'youtube:?*' OR stream_ref_v5 GLOB 'twitch:?*' OR stream_ref_v5 GLOB 'twitcasting:?*'
    OR (stream_ref_v5 GLOB 'niconico:lv[0-9]*' AND substr(stream_ref_v5, 12) NOT GLOB '*[^0-9]*')
    OR (stream_ref_v5 GLOB 'twitch-channel:?*' AND substr(stream_ref_v5, 16) NOT GLOB '*[^a-z0-9_]*'))));
ALTER TABLE news_item ADD COLUMN link_url_v5 TEXT CHECK (link_url_v5 IS NULL OR (length(link_url_v5) <= 300
  AND (link_url_v5 GLOB 'https://store.vspo.jp/*' OR link_url_v5 GLOB 'https://event.vspo.jp/*' OR link_url_v5 GLOB 'https://vspo.zaiko.io/*')));
ALTER TABLE news_item ADD COLUMN link_image_url_v5 TEXT CHECK (link_image_url_v5 IS NULL OR (length(link_image_url_v5) <= 400
  AND (link_image_url_v5 GLOB 'https://store.vspo.jp/cdn/shop/*' OR link_image_url_v5 GLOB 'https://event.vspo.jp/?*'
    OR link_image_url_v5 GLOB 'https://media.zaiko.io/zaiko/?*')
  AND link_image_url_v5 NOT GLOB '*%2[EeFf]*'
  AND link_image_url_v5 NOT GLOB '*/.[/?]*' AND link_image_url_v5 NOT GLOB '*/..[/?]*'
  AND link_image_url_v5 NOT GLOB '*/.' AND link_image_url_v5 NOT GLOB '*/..'));
UPDATE news_item SET stream_ref_v5 = stream_ref, link_url_v5 = link_url, link_image_url_v5 = link_image_url, revision = revision + 1
  WHERE stream_ref IS NOT NULL OR link_url IS NOT NULL OR link_image_url IS NOT NULL;
ALTER TABLE news_item DROP COLUMN stream_ref;
ALTER TABLE news_item DROP COLUMN link_url;
ALTER TABLE news_item DROP COLUMN link_image_url;
ALTER TABLE news_item RENAME COLUMN stream_ref_v5 TO stream_ref;
ALTER TABLE news_item RENAME COLUMN link_url_v5 TO link_url;
ALTER TABLE news_item RENAME COLUMN link_image_url_v5 TO link_image_url;
CREATE TABLE news_link_check_v5 (
  link_url TEXT PRIMARY KEY CHECK (length(link_url) <= 300
    AND (link_url GLOB 'https://store.vspo.jp/*' OR link_url GLOB 'https://event.vspo.jp/*' OR link_url GLOB 'https://vspo.zaiko.io/*')),
  read_id TEXT NOT NULL CHECK (length(read_id) = 36),
  checked_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%SZ', checked_at) IS checked_at),
  failures INTEGER NOT NULL CHECK (failures BETWEEN 0 AND 99),
  image TEXT CHECK (image IS NULL OR (length(image) <= 400 AND (image GLOB 'https://store.vspo.jp/cdn/shop/*'
    OR image GLOB 'https://event.vspo.jp/?*' OR image GLOB 'https://media.zaiko.io/zaiko/?*')))
) WITHOUT ROWID;
INSERT INTO news_link_check_v5 (link_url, read_id, checked_at, failures, image)
  SELECT link_url, read_id, checked_at, failures, image FROM news_link_check;
DROP TABLE news_link_check;
ALTER TABLE news_link_check_v5 RENAME TO news_link_check;
