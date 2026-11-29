-- Picture provenance and media retry state (PR #1450, GPT-6 Pro review round 1,
-- 2026-10-09). The writer reads each post's own picture from X (and, for a
-- post without one, a related post's: image_from). It must know where a stored
-- picture came from, and how its last read of X went. Additive; apply before
-- the code that writes them. Older code ignores the columns.
--
-- image_origin:
--   caller  : image_url the caller sent as the post's own;
--   own     : the post's own (or its quoted post's) media, read from X;
--   related : another post's picture, named by image_from and checked on X;
--   account : the posting account's picture (no media anywhere);
--   cleared : the caller cleared image_url: no automatic rediscovery from
--             the same posts (a new post may set a picture again);
--   none    : X answered for every post read and none had any picture;
--   NULL    : older rows, or no picture yet because X could not answer.
ALTER TABLE news_item ADD COLUMN image_origin TEXT CHECK (image_origin IS NULL
  OR image_origin IN ('caller', 'own', 'related', 'account', 'cleared', 'none'));
-- Failed reads of the item's posts on X in a row, and when X was last asked:
-- a retry waits 1 h, 2 h, then 4 h, and stops after four failures.
ALTER TABLE news_item ADD COLUMN media_failures INTEGER NOT NULL DEFAULT 0 CHECK (media_failures BETWEEN 0 AND 100);
ALTER TABLE news_item ADD COLUMN media_checked_at TEXT CHECK (media_checked_at IS NULL
  OR strftime('%Y-%m-%dT%H:%M:%SZ', media_checked_at) IS media_checked_at);
-- The newest posted_at among the posts an explicit clear covered (review round 2): posts at or
-- before it never give the item a picture automatically, even from an answer already in hand;
-- a later post may. NULL when the picture was never cleared.
ALTER TABLE news_item ADD COLUMN media_after TEXT CHECK (media_after IS NULL
  OR strftime('%Y-%m-%dT%H:%M:%SZ', media_after) IS media_after);
-- Whether X has answered for the post's media, with a picture or without (review round 3): a retry
-- reads only the item's posts it has not, oldest first and a few a call, so a post whose read failed
-- is read again however many older posts answered empty. Older rows start unanswered.
ALTER TABLE news_source ADD COLUMN media_answered INTEGER NOT NULL DEFAULT 0 CHECK (media_answered IN (0, 1));
