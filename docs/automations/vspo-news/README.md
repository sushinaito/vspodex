# VSPO news & events (`/events`)

An hourly Grok Bot routine searches X for VSPO news and publishes the
noteworthy items to `/events`. Its X access has no API cost: 1,000 reads/day
are included. The page also lists every member's birthday and debut
anniversary for the coming month, and links any tile to its stream when one
exists.

The page replaces the CR Cup entry in the sidebar's **Event** group (owner,
2026-10-08). The design is variant "B · Feed" (owner, 2026-10-09; it replaced
"D · Match Day", whose per-member and per-kind colours made the page too colourful).

```
Grok Bot "X" bot, routine vspodex-news (hourly :15 JST) ── GROK-ROUTINE.md
  news_context → X search (≤ 25 reads, ≤ 30/min) → news_publish (≥ 10 s apart) → summary
       │  POST JSON-RPC (MCP), Authorization: Bearer NEWS_MCP_TOKEN
       ▼
www.vspodex.app/api/news/mcp ── cloudflare/news-mcp.ts, before OpenNext
  lib/news/publish.ts validates → X oEmbed confirms each new post's author
  → write with the caps inside the database
       ▼
D1 vspodex-news (NEWS_DB) ── cloudflare/migrations/news/0001–0005.sql
       ▼
/events (app/[locale]/events) ── lib/news/server.ts, ≤ 1 refresh/min per warm isolate
  + roster calendar (APP_DB channel: birthday, debut_date, accent_color)
  + stream links (APP_DB stream, expression index, ≤ 200 rows)
  + 60 s TEMP-UNCACHE CDN rule
```

## Why this shape

- **Grok can only send a static bearer header.** The web app's internal
  endpoints use HMAC signatures, so Grok can't call them. Bearer-token MCP is
  the pattern Grok already uses for `/mcp/corrections`.
- **The endpoint runs on the Cloudflare web Worker, not Render.**
  - The Render worker reaches D1 only through the signed `/api/internal/d1`
    transport, and that transport serves only `APP_DB`.
  - Adding a table to `APP_DB` would change its pinned catalog hash. Both web
    and worker then refuse to serve, and no post-cutover runbook exists for
    that.
  - A separate D1 database avoids all of this. It follows the
    `PRODUCT_USAGE_DB` / `SEARCH_BUDGET_DB` precedent: its own
    `migrations_dir`, applied by hand.
  - It also contains a leak: the token can only touch news rows.
- **No Render dependency for the pipeline.** The datacenter challenge rule
  only covers GET/HEAD, and `/api/` is exempt, so Grok's POSTs reach the
  endpoint.

## MCP endpoint

`cloudflare/news-mcp.ts` mirrors the transport of
`apps/worker/src/review/http.ts`:
- Hand-rolled JSON-RPC over POST. Methods: `initialize`, `ping`,
  `tools/list`, `tools/call`; notifications get 202.
- Accepted protocol versions: `2025-03-26`, `2025-06-18`, `2025-11-25`.
- Any `Origin` header gets 403. Bodies are read incrementally, with or
  without `Content-Length`: past 16 KiB the request gets 413, and a body not
  finished within 5 s gets 408. Nothing already read is executed. Responses
  are capped at 24 KiB.
- The bearer token (`NEWS_MCP_TOKEN`, at least 32 characters) is compared by
  digest. The endpoint answers 503 while it is unset.
- `NEWS_MCP_RATE_LIMITER` allows 60 requests per minute per client IP. It runs before the token check, so guesses and floods stop at the limiter.

| Tool | Does |
|---|---|
| `news_context` | Newest items (id, kind, status, ja/en title, dates, source IDs), the roster (slug, names, X handles), the Gemini reviews and store lookups left today (JST), and `image_retry`: the listed items whose store image may be written (a read already found it) or read again now, and those posted in the last 3 days that have no picture at all and no store link. Read-only. |
| `news_publish` | Validate, confirm new sources on X, then create the item. If an item already has one of the source posts, update that item instead: text merges, omitted or null fields keep their stored value, and `clear: [...]` removes `starts_at`, `ends_at`, `image_url`, `stream_url`, `link_url` or `members`. An identical re-publish writes nothing. |
| `news_withdraw` | Hide one item, with a reason. The charge and the change both re-check inside the batch that the item is still published, so two withdrawals at once change it and charge once. |
| `news_retry_image` | Read again the picture of one item from `image_retry`: its store page, under the same rules as an identical re-send, or, for an item with no store link and no picture (not cleared, not answered empty, its wait over), its posts' media on X (at most four a call: the oldest posts X has not answered for yet). It writes the outcome as the item's only change, against the revision it read. The routine calls it for at most one item a run; the list puts the least recently tried first. |
| `news_roster` | Save one tournament team that includes an active VSPO member to APP_DB `app_tournament_roster` (v8, 2026-11-22), the table the collaborator reviewer's `lookup_roster` reads, through the daily reviewer's writer (`editD1TournamentRoster`). The source post is confirmed by oEmbed: at most 30 days old, by @Vspo77, @VSPO_EN or a member's own account (its real author, which replaces the URL's handle), so only VSPO and the members can supply a roster. That bounds the source, not the reading: the members are the routine's reading of the post, so the instant reviewer marks a roster citing an X post `from_x_post` and its participation check reads the post's pictures itself before the roster counts, and the daily reviewer audits these rosters. Up to four of its images, else the quoted post's picture, are kept as sources. A new or changed team queues `app_review_recheck` for at most 3 live, visible streams of its VSPO members, leaving out any asked about in the last 30 minutes before the limit applies; an identical re-save answers `unchanged`. A failed write answers "retry next run". |

**Validation** (`lib/news/publish.ts`, unit-tested):
- **Structure:**
  - Unknown fields or locales are rejected.
  - Titles are ≤ 80 characters and summaries ≤ 280, plain text: no HTML or
    links, control characters stripped.
  - `ja` or `en` is required.
- **Dates:** ISO 8601 with offset and real calendar fields (no Feb 30 or
  24:00, which `Date.parse` would roll over), stored in UTC, within −120/+400
  days of now. `ends_at` ≥ `starts_at` is checked on the merged item that
  will be stored, and again by a database CHECK.
- **Sources:**
  - 1–4 X post URLs; `twitter.com` and `?s=` forms are normalized.
  - The post time is decoded from the ID. Posts in the future are refused.
  - A post the database does not hold yet may be at most 30 days old; an item
    that already cites an older post may still name it, so a follow-up a
    month later updates the same item.
  - The oldest source names the item: `x-<id>`.
  - Posts already stored must all belong to one item, or the publish is
    refused.
  - Sources are inserted with a plain `INSERT` in the write batch. If a
    concurrent publish claimed one meanwhile, the whole batch rolls back,
    budget included, and the publish is redone once against the new owner.
  - An item cites at most 16 posts.
- **Concurrent writes:** each item carries a `revision`. The writer reads
  the item first, merges against that read, and writes the next revision.
  Database triggers abort the whole batch (budget included) in three cases:
  - another write landed first (a trigger requires every update to set
    `revision + 1`, and a withdrawal bumps it too);
  - the item is no longer published;
  - the item would pass 16 posts.

  The loser is then redone once against the fresh state, so a concurrent
  clear survives, `last_posted_at` never goes back, and a withdrawn or full
  item is refused.
- **Official and verified:**
  - Each new post is confirmed through `publish.twitter.com/oembed`. Its real
    author replaces the handle in the URL, so a fan post behind an `@Vspo77`
    URL is recorded as the fan's.
  - Official means the author is `Vspo77`, `VSPO_EN` or a member's own handle.
  - `importance: 3` needs an official source.
  - X down → nothing is written, and Grok is told to retry next run.
- **Members:** slugs, Japanese/English names or aliases are resolved against
  the roster. Unknown names are dropped and reported, never invented.
- **Links:**
  - `image_url` must be `pbs.twimg.com` media only. It is optional: for each
    new post the endpoint reads X's public embed JSON
    (`cdn.syndication.twimg.com/tweet-result`, the source X's own embed widget
    and react-tweet use; `lib/news/x-media.ts`). The tile then gets the post's
    first attachment (a photo, or a video's still), else the quoted post's,
    else the author's 400×400 picture (`profile_images`). The caller's
    `image_url` wins; the item's stored media is kept; a new post's media
    replaces a stored author picture. One read per new post (at most four a
    publish), 4 s deadline, 256 KiB body cap, no charge (it is free). If X
    cannot answer, the item is published without a picture, with a warning,
    and `news_context` lists it under `image_retry` for three days. Owner,
    2026-10-09: every post shows a thumbnail (design B). Four of fifteen items
    then had none: two text-only posts, one quote, and one post whose photos
    Grok never sent.
  - `image_from` (optional) is the X post that shows the same product or
    event, for a post with no picture of its own: for example GALLERIA's
    earlier announcement of the collab PC, behind its text-only end-of-sale
    post. Owner, 2026-10-09: Grok may look for related pictures. The endpoint
    reads that post the same way. It keeps the picture (`image_url`, else the
    post's first attachment) only if that post really shows it and is by the
    item's own source account, VSPO or a member. Otherwise it drops it with a
    warning, and the news still publishes. A post's own media always wins, and
    X is not asked about the related post then. The picture order is: the
    post's own, the related one, members' portraits, the account picture, the
    kind's outline.
  - **Picture state (migration `news/0004.sql`, applied before the code that
    writes it):** `news_item.image_origin` records where the picture came
    from (`caller`, `own`, `related`, `account`), or that the caller cleared it
    (`cleared`), or that X answered with nothing (`none`). `media_failures` and
    `media_checked_at` record failed reads of X. GPT-6 Pro review round 1 on
    #1450 found the consequences:
    - A cleared picture is never restored from the posts already cited. A new
      post may bring one again.
    - A stored related picture gives way to a later post's own photo.
    - A conflict retry applies the answers its first attempt already had,
      without asking X again.
    - `image_from` matches X's other URL form for the same attachment and
      stores X's own URL.
    - Trust covers every account the item already cites.
    - A failed read waits 1 h, 2 h, then 4 h, and stops after four failures.
      `news_retry_image` enforces the same rule.
    - `image_retry` lists the least recently tried item first, because the
      routine takes the first.
  - Round 2 (#1450) found the following; all fixed:
    - `media_after`, the newest post an explicit clear covered: those posts
      never give the item a picture automatically, not even from an answer a
      conflict retry already holds. A later post may.
    - A new post's failed read stays retryable whatever the older posts'
      state was, and the retry reads only posts after `media_after`.
    - A new post's empty answer does not settle an older post that is still
      unresolved.
    - Embed JSON that is not the asked post (another ID, an error envelope,
      a changed shape) counts as a failed read, never as "no picture"; only a
      404 or a tombstone means the post is gone.
    - Recording an older row's origin never reads a store page inside its
      wait.
  - Round 3 (#1450) found one; fixed: `news_source.media_answered` records
    that X answered for a post (with media or without). `news_retry_image`
    reads at most four posts a call, the oldest still unanswered, so a newer
    post whose read failed is read again however many older posts answered
    empty. The item settles on `none` only when every post after
    `media_after` is answered; a call that read without failing leaves no
    wait, and the next carries on from the posts left.
  - Round 4 (#1450) found one; fixed: only posts weighed by the post-picture
    rules count as answered. An `image_from` read of a cited post uses
    stricter rules (the post's own attachments only), so its refusal leaves
    the post unresolved, and the retry still finds its own or quoted photo.
  - `stream_url` must be one YouTube video (`watch`, `youtu.be`, `live`) or
    one Twitch VOD, stored as `youtube:<id>` / `twitch:<id>`. It is only
    Grok's claim, because the verified X post does not prove it names that
    video. The page follows it only to our own watch page, and only when we
    store that stream on the channel of one of the item's members.
  - `stream_url` may also name a stream VspoDex does not play, announced
    before any VOD exists (Grok survey of 60 days of posts, 2026-10-09: 13
    TwitCasting posts from 6 members, 5 niconico posts for the main part of
    #ぶいすぽ激ロー): a TwitCasting caster or movie (`twitcasting:<id>`,
    `twitcasting:<id>/movie/<n>`), a niconico live (`niconico:lv<n>`), or a
    Twitch channel (`twitch-channel:<login>`, lower case). The tile and the
    featured tile show a plain "Watch on TwitCasting / niconico / Twitch"
    link-out (`lib/news/link-outs.ts`), beside the tile's own link, rebuilt
    on the site's own host. They are never looked up as stored streams, never
    sent to `/watch`, and never embedded. Migration 0005 widens the
    `stream_ref` CHECK to these forms.
  - `link_url` must be an official page: a `store.vspo.jp` product, an
    `event.vspo.jp` event page or a `vspo.zaiko.io` ticket page (query and
    fragment dropped; at least 44 offline-event posts in the survey). The
    endpoint reads the page's first 64 KiB for its og:image and keeps it only
    on that site's own image host: `store.vspo.jp/cdn/shop/` (sized to
    960 px), `event.vspo.jp` itself, or `media.zaiko.io/zaiko/` for ZAIKO
    (measured from a Worker on 2026-10-09: both sites answer without a
    User-Agent too, and name their og:image within the first 4 KB). The page
    shows that image ahead of the post's own media, and links out to the page
    ("Store", "Event page", "Tickets"). The CSP's `img-src` admits the three
    image hosts, and NEWS_DB CHECKs (migrations 0002 and 0005) pin both
    columns to them. A page without a usable image keeps the post's own.
  - A site sometimes refuses the Worker's lookup (the store gave 403 on
    2026-10-09 at 12:13 and 12:20 JST, fine from 12:35). The warning names the
    site and why ("store answered 403", "event site timed out", "ticket site
    unreachable") and when the page can be read again. An identical re-send, or `news_retry_image`, reads a
    stored link without an image again, 1 h after the failed read, then 2 h
    and 4 h after the next ones. It stops after four failures in a row or
    once the page answered; an update still reads it. The routine re-sends
    nothing already on the page, so `news_context` lists the items whose
    image may be written or read now (`image_retry`; reads only while store
    lookups are left) and the routine retries one a run. `news_link_check` (migration 0003) keeps
    each store page's last read, whatever item links it, recorded with its
    charge under a random read ID. Concurrent retries (identical re-sends or
    `news_retry_image`) that saw the same read admit at most one store
    lookup; a publish that changes an item still reads the page on its own.
    A late "no image" answer never settles a later failed read.
    An image a read found is kept there until an item stores it, whatever
    later reads answer, so a write that fails (another write changed the
    item) loses nothing: the next write stores it without another read.
- **Wording review** (`lib/news/wording.ts`, owner request 2026-10-09):
  every new or changed title and summary goes to Gemini (`gemini-3.8-flash`,
  secret `GEMINI_API_KEY`) before anything is written. Gemini returns all four
  languages, made consistent (following the languages the routine just sent),
  natural and in the right script, with members' Japanese names, and may not
  add facts.
  - zh-Hant follows Taiwan usage, with the rules written in Chinese like the
    subtitle translator's ("自然台灣繁體中文"). They list mainland words to
    replace (视频→影片, 信息→資訊, 鼠标→滑鼠, 手办→公仔, …) and say
    "不是把簡體字轉成繁體字".
  - A deterministic check refuses a review that changed any member's Japanese
    name in the ja or Chinese text. The names a field must keep come from the
    text the review follows, with the prompt's precedence: fresh ja, else fresh
    en, else the other fresh languages, else (a field not rewritten) its stored
    text. An older translation that a fresh rewrite contradicts demands nothing.
    Chinese grammar applies to descriptive prose only; member names and
    official titles stay verbatim, particles included. Its answer must pass the same plain-text and length rules as
  the routine's input. If the review is unavailable or unusable, nothing is
  written and the routine is told to retry next run. `wording_hash` (SHA-256
  of the text as sent) lets an identical re-send skip the review and the
  write. Reviews are charged before each call to `news_call_budget`
  (kind `review`), at most 60 per JST day.
- **Caps:** publishing has no write cap (owner, launch 2026-10-09: "just
  add everything first"). The hourly cap of 6 and the daily cap of 24 are
  gone, and no `h:`/`d:` rows are written, so 0001's clauses for them are
  inert. What stays capped:
  - 10 withdrawals per day (a CHECK on `news_budget`);
  - the paid outbound calls: Gemini reviews 60 and store lookups 30 per JST
    day (`news_call_budget`, charged before each call). New or changed
    wording needs a review, so the review cap is the practical bound on new
    items a day.
- **Roster:** publishing needs the APP_DB roster (members, official handles).
  When it is unavailable, `news_publish` fails retriably; `news_context`
  still answers, without names, and `news_withdraw` does not need it. Only
  resolved rosters are cached (10 min).

## Page

`app/[locale]/events/page.tsx` renders `FeedDesign` (`_design-feed.tsx`). The
page adds no colour of its own: the site's greys, with the artwork as the only
colour.
- a full-width "next up" tile on its artwork with a countdown, a small client
  component that starts from the server's snapshot and then follows the
  visitor's clock;
- the schedule (`_schedule.tsx`, a client component): this week as seven
  columns on desktop, a date strip and the picked day on phones, and a
  button for the whole month. What it shows (`_matchday-data.ts`, owner,
  2026-10-10):
  - **Starts and closes:** each item shows where it starts and where it
    closes, and nothing between. A start or close earlier today stays on
    today, dimmed and ticked. Until 2026-10-10 only an item's next moment was
    shown, so the GiGO release vanished from the schedule at 00:00 on its day.
    An item whose start and end fall within 12 h, or on one JST day, gets one
    row.
  - **Multi-day events:** an item of kind `event` (something people go to in
    person: a collab café or restaurant, a pop-up, a store or arcade campaign,
    a venue) that runs over several days shows on every day it covers, as a
    bar. Its first day reads "Starts", the first shown day "Ongoing · until
    M/D", and its last day "Last day". The days between are light rows with no
    calendar link. At most 4 events span at once, those closing soonest; the
    rest keep a start and a close.
  - **Goods on sale** (merch, an online collab or campaign) keep only their
    start and their close, however long the window. Routine v6 asks Grok to
    file in-person events as `event`.
  - **Featured tile:** still the next moment to come;
- the posts as cards, each tile a single link. Every tile has a picture
  (owner, 2026-10-09): the post's image; else its members' portraits over a
  blurred copy; else the posting account's picture (a `profile_images` URL)
  the same way; else the kind's outline;
- "Add to Google Calendar" on the featured tile and beside every schedule row
  (`app/[locale]/events/_calendar.ts`): Google's event template link, so
  there is no API, key or storage. Streams last 2 h; other starts last 1 h,
  or until the item's own end when that is within 12 h. Deadlines become a
  30-minute reminder ending at the deadline. Date-only items, birthdays and
  anniversaries are all-day events on the JST date. A multi-day event is one
  all-day event from its JST start date through its JST end date. The link is identical for
  every visitor, so the page stays in the shared cache.

`lib/news/server.ts` wires `lib/news/page-data.ts` (the loader) to
`lib/news/snapshot.ts`:
- Only resolved data is kept, because a pending promise must not cross
  Workers request contexts.
- A warm isolate refreshes at most once a minute, serving the stale snapshot
  to other requests meanwhile.
- A cold isolate loads per request until its first snapshot.
- An abandoned refresh releases its claim after 30 s.
- Fills are ordered by a generation counter, so an older fill never replaces
  a newer one.
- **Failures:**
  - A feed or roster failure keeps the last good page. It is retried 10 s
    after the failure lands, not on every request.
  - The two link lookups (time windows, stored references) fail
    independently, and each keeps its own results. A lookup that worked
    replaces its previous results, even with none. A lookup that failed
    reuses only its own previous results, and only for tiles whose kind,
    start, stream reference and member channels are unchanged. Any other
    tile falls back to its X post or channel page. A stream reference the
    stored-reference lookup declines also removes a window link to that same
    stream, so neither saved result can bring it back.
  - A cold isolate whose first load fails renders an empty page for that
    request only. The snapshot does not keep it, and
    `withholdNativeResponse()` keeps it out of the shared response cache.

It reads:

- **News feed** (`lib/news/read.ts`): one read-only batch from `NEWS_DB` over
  three bounded index ranges, so expired history is never scanned:
  - the 60 newest posts of the last 30 days;
  - the 40 soonest upcoming starts;
  - the 40 soonest open or upcoming windows (`ends_at`).

  The last two give the schedule its own selection, so sixty newer posts
  cannot push out an older deadline. Upcoming moments beyond those 40 appear
  as they come closer. Each item returns its first post (the tile's link)
  and its three newest: at most 140 items and 560 sources. Feed order uses
  the stored `last_posted_at`. The "official" badge comes from all of an
  item's posts, not only the four shown.
- **Roster calendar** (`lib/news/roster-store.ts`, D1 with a PostgreSQL twin):
  - members with a birthday or debut date (≤ 80 rows), through `cachedQuery`
    with a 1 h fill;
  - `lib/news/roster-calendar.ts` computes the birthdays and anniversaries
    from today through the same date next month (JST), that last day
    included. Shared days are grouped (anniversaries also by debut year), and
    a leap-day birthday falls on Feb 28 in other years.
- **Stream links** (`lib/news/stream-links.ts`): one bounded lookup through
  the `app_worker_stream_channel_anchor` expression index:
  - a birthday or anniversary row links to that member's stream that day,
    found by title (誕生/生誕/birthday, 周年/anniversary/記念);
  - a stream-like item (stream, event, collab, milestone) links to its
    member's stream within ±90 minutes of `starts_at`;
  - `stream_url` links to `/watch/…` only when we store that stream on one of
    the item's members' channels; otherwise the item keeps the ±90-minute
    match or its X post. Every distinct reference on the page (≤ 140) is
    looked up;
  - without a link, a post opens its X post, and a birthday row opens the
    member's channel;
  - a failed lookup only drops the links.

Registration:
- `/events` and the four locale forms are on `TEMP_UNCACHE_CDN_ROUTES`.
- `isLocalizedEventsPath` keeps `/ja/events` free of `Set-Cookie` and Auth.
- The **Event** nav group is permanent, with a new `news` icon.
- The mobile header shows `news.title`.
- The audited no-session file list includes the page.

## CR Cup retirement (owner: hide on ship)

- **Page, state API and poll:** `CR_CUP_APEX_11.closesAt` is now
  2026-10-09 00:00 JST. That is before this release can land, so all three
  are hidden on ship, without deleting code.
- **Redirect:** `closedCampaignHref` now sends visitors to `/events`.
- **Menu:** `CAMPAIGN_ITEM` in `nav-groups.ts` is the slot a future campaign
  sets.
- **Worker:** `openScheduledCupWindows` runs only with
  `EXTERNAL_LIVE_CUP_WINDOWS=on`. It used to make a database round trip every
  30 s (about 2,880 a day) after the last window had passed.
- **Reuse:** see `docs/campaigns/README.md`.

## Operations

1. **Create the databases** (done 2026-10-08, APAC):
   - production `vspodex-news` (`882e6049-…`);
   - staging `vspodex-staging-news` (`04122f24-…`).
2. **Apply each migration by hand before the deploy that reads it**, staging
   first, one file at a time (0002–0005 were applied this way; never
   `migrations apply`, which would replay files already applied):
   ```bash
   pnpm --dir apps/web exec wrangler d1 execute NEWS_DB --remote --env staging --file cloudflare/migrations/news/0005.sql
   ```
   ```bash
   pnpm --dir apps/web exec wrangler d1 execute NEWS_DB --remote --file cloudflare/migrations/news/0005.sql
   ```
   A file runs as one import: if a statement fails, the database returns to
   its earlier state. Note the Time Travel bookmark (`wrangler d1 time-travel
   info NEWS_DB`) before a production apply.
3. **Set the token per environment.** Generate it locally; never print it.
   ```bash
   pnpm --dir apps/web exec wrangler secret put NEWS_MCP_TOKEN --env staging
   ```
   Production is the same without `--env`.
4. **Grok:** the owner entered the production token in the X bot's masked secret field (stored as `VSPODEX_NEWS_TOKEN`). The routine calls the endpoint directly with it, because Grok cannot register a bearer-header connector. The routine was installed and read back; see `GROK-ROUTINE.md`.
5. **Staging cannot be reached by Grok**, because it is IP-restricted. It is
   verified with the same MCP calls from the allowlisted machine.

**To stop the routine:** pause the routine in Grok (Details → Routines), or remove the Worker secret.
Without the secret the endpoint answers 503 and the page keeps what it has.
**To hide one item:** call `news_withdraw` with its id.

## Quota impact

- **Meters:**
  - X reads (the Grok Bot allowance) and Grok routine runs;
  - Cloudflare Workers requests and CPU;
  - D1 rows on `vspodex-news`;
  - D1 rows read on `vspodex-app` (roster and stream links);
  - Render worker D1 round trips (reduced).
- **Enforced limits** (the endpoint and database refuse beyond them):
  - **Writes:** not capped; a publish with new or changed wording is bounded
    by the 60 Gemini reviews a day, and one that changes only sources or
    dates by the routine's own pace (hourly, ≤ 25 X reads since v7). One publish
    writes 1 item row, at most 4 new source rows and their index entries.
    Withdrawals: 10 a day.
  - **oEmbed:** only for posts not yet stored, at most 4 per publish, within
    the per-IP rate limit of 60 requests a minute (free, no X quota).
  - **Page reads:** at most 140 items and 560 sources per feed read, over
    index ranges; the integrity test pins under 600 rows read with 2,000
    expired items present.
  - **APP_DB stream links:** at most 80 windows and 200 rows per lookup, plus
    one stored-ref lookup of at most 140 distinct refs (one per feed item),
    through the expression index.
    The runtime test pins under 40 rows read for a 606-stream table.
  - **Gemini:** at most 60 reviews per JST day (DB-enforced, charged before
    the call), about 1k input and 330 output tokens plus medium thinking
    (0.7k–3.1k tokens, 7–22 s) each; expected under 15 a day. On the owner's
    own Gemini key.
    - Default thinking used 1.3k–3.8k tokens and, sharing the 4,096-token
      output cap, truncated about one answer in eight on staging (2026-10-09).
    - Low thinking was fast but garbled member names (甘結もか → 甘結も家)
      and left Japanese の in Chinese.
    - Medium thinking within an 8,192 ceiling got every probe right.
  - **Store, event and ticket pages:** at most 30 lookups per JST day in
    all, enforced in `news_call_budget` (kind `store`): each is charged before it is sent and
    stays charged even if the publish then fails. A publish that writes
    looks up a new link, or a stored link with no image yet. An identical
    re-send or `news_retry_image` looks up a stored link with no image only
    when its wait has passed (1 h, 2 h, 4 h after failed reads; at most 4
    failed reads in a row per page). An image a read already found is
    written without a lookup. A conflict retry reuses the first lookup.
    Past the cap the item is published without the image. A
    lookup is at most 3 requests (the page and two redirects on the page's
    own host, 4 s each) and keeps at most 64 KiB. An image the column refuses is
    dropped and the item written without it.
  - **Bodies:** requests up to 16 KiB within 5 s, responses up to 24 KiB.
  - **Team rosters (`news_roster`):** one team a call; the routine saves at most 24 new or changed teams a run.
    Each call costs one oEmbed request and one embed-JSON read, plus one APP_DB batch: the writer's state read and
    upsert. The writer counts the saved teams for its 500-team limit, so the batch reads about N rows for an update
    or an unchanged team and 2N for a new one (N saved teams): measured 404 and 801 with 400 saved, at most about
    1,000 at the limit (runtime test). A new or changed team adds one recheck insert through the slug and
    (channel, status) indexes and the recheck key; the runtime test pins it under 40 rows read for a 610-stream table. Each queued recheck is one instant-reviewer run (a few cents)
    inside its daily dollar cap. There are at most 3 a save and none for a stream asked about in the last 30 minutes.
    The table holds at most 500 teams.
- **Expected traffic** (routine text and schedule, not enforced):
  - **X:** ≤ 25 reads × 24 runs = ≤ 600/day of the 1,000/day allowance
    (routine v7; never more than 30 in a minute, the connection's own limit).
  - **Workers:** about 10 MCP requests a run, ≤ 240 a day, about 1 s CPU a
    day.
  - **Page fills:** each warm isolate refreshes at most once a minute: one
    news batch and two APP_DB lookups, plus the roster through
    `cachedQuery` (1 h). Cold isolates may load once per concurrent first
    request.
  - The total is ≪ 1% of the current ~9M APP_DB rows read per hour.
  - **Render:** −2,880 D1 transport calls/day from gating the cup-window
    opener.
  - **Supabase and GitHub Actions:** none.
  - **Deploys:** the normal release: one web deploy and one worker deploy.
- **Guard/measurement:**
  - Publishing has no write cap. Database checks retain 10 withdrawals,
    60 Gemini reviews and 30 store lookups per JST day; outbound calls are
    charged before dispatch. Wording review uses medium thinking and an
    8,192-token ceiling. Body/response caps and the rate limiter remain in
    the endpoint.
  - The 60 s CDN rule plus the one-minute snapshot.
  - Bounded `LIMIT`s on index ranges, `INDEXED BY`, and read-only receipt
    checks.
  - The unit, workerd and APP_DB runtime tests pin the caps, the limits and
    the rows read.
  - The routine's one-line `X reads R` summary.
  - D1 analytics for both databases one day after release.
