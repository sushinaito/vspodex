import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1SearchStore } from './d1-store';
import type { SearchTab } from './tabs';
/**
 * Read-side queries for /search.
 *
 * Replaces the two inline queries the search page used to carry. Three things
 * were wrong with those and are fixed here:
 *
 *   1. **One `.limit(20)` covered every stream bucket.** Live, upcoming, and
 *      past were sliced out of a single 20-row relevance-ranked result set, so
 *      a query with thousands of archives ("花芽" matches 3,259 streams) showed
 *      exactly 20 of them and no way to reach the rest. Each bucket now has its
 *      own query, and the past bucket paginates.
 *
 *   2. **Streams matched on title only.** A talent's archive is only findable
 *      by name if they happen to put their own name in every title. Streams now
 *      also match through their channel (display name, slug, aliases, agency
 *      alias) — the arm that makes "花芽" return 3,259 rows rather than 3,099.
 *
 *   3. **Categories weren't searchable at all.** `雑談` / `Apex` / `歌枠` are
 *      classification values, not title substrings. They're matched through
 *      `stream_classification` now, and surfaced as their own result section
 *      linking to the `/category` browse page.
 *
 * Plus clips and clip channels, which had no search path whatsoever.
 *
 * Ordering differs per bucket on purpose. Live/upcoming rank by imminence
 * (viewers, then start time) because the user wants something watchable now.
 * The archive ranks by recency, not trigram similarity: across thousands of
 * near-identical matches similarity is noise, and "newest first" is what every
 * other archive surface in the app does.
 */

import {
  getDb,
  channel,
  stream,
  streamClassification,
  clipVideo,
  clipChannel,
  sql,
  eq,
  and,
  or,
  desc,
  asc,
  inArray,
  isNotNull,
  visibleArchiveStream,
  visibleChannel,
  visibleClip,
  visibleStream,
  type Platform,
  type StreamStatus,
} from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';
import { expandAliasesToTeams } from '@/lib/groups';
import { clipMatchPredicate } from './clip-matches';
import {
  suggestCategories,
  mergeCategoryHits,
  type CategoryHit,
} from '@/lib/streams/categories';
import { expandGameQuery } from '@/lib/streams/game-aliases';
import { notFreeChatTopicSql } from '@/lib/streams/match-clauses';
import { listSongIndex } from '@/lib/music/catalog-queries';
import { matchSongList, type SongIndexEntry, type SongMatchPage } from '@/lib/music/song-match';
import { deriveStreamDisplayState } from '@/lib/streams/display-state';

/** Wildcard-escaped `%q%` for ILIKE. `%`, `_`, `\` are LIKE metacharacters. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * `game_canonical ILIKE` arms for the English names a query denotes through
 * the kana/romaji alias table — モンハン → "%Monster Hunter%", エペ →
 * "%Apex Legends%".
 *
 * Needed because `game_canonical` is what the classifier writes and the
 * classifier writes English: 845 of 873 distinct values are pure ASCII. A
 * literal ILIKE on モンハン matches zero rows no matter how the query is
 * spelled, so the Japanese form has to be resolved before it reaches SQL.
 *
 * Empty for a query that denotes no game, letting callers skip the arms.
 */
function gameAliasArms(q: string): SQL[] {
  return expandGameQuery(q).map(
    (canonical) => sql`${streamClassification.gameCanonical} ILIKE ${likePattern(canonical)}`,
  );
}

// ─── Channels ────────────────────────────────────────────────────────────────

export interface SearchChannelHit {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
}

/**
 * The channel-match predicate, shared by the Channels section and by the
 * stream/clip queries that need "streams *by* a matching channel".
 *
 * `aliases` is the addition over the old inline version: the column already
 * feeds the client-side autocomplete index (kana / romaji / nicknames, so
 * "shibuhal" and "ハル" both resolve there), but the server-rendered search
 * page ignored it — typing a nickname found the channel in the dropdown and
 * then nothing on the results page.
 */
function channelMatchClause(q: string): SQL {
  const like = likePattern(q);
  const alias = expandAliasesToTeams(q);
  const arms: Array<SQL | undefined> = [
    sql`${channel.displayName} ILIKE ${like}`,
    sql`${channel.slug} ILIKE ${like}`,
    sql`${channel.displayName} % ${q}`,
    sql`EXISTS (SELECT 1 FROM unnest(${channel.aliases}) AS a WHERE a ILIKE ${like})`,
  ];
  if (alias.teamKeys.length > 0) arms.push(inArray(channel.legacyTeam, alias.teamKeys));
  return or(...arms)!;
}

export async function searchChannels(q: string, limit = 24): Promise<SearchChannelHit[]> {
  const like = likePattern(q);
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchChannels(q, limit);
  const db = getDb();
  const rows = await db
    .select({
      id: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      avatarUrl: channel.avatarUrl,
    })
    .from(channel)
    .where(and(visibleChannel, channelMatchClause(q)))
    .orderBy(
      desc(sql`GREATEST(
        CASE WHEN ${channel.displayName} ILIKE ${like} THEN 0.9 ELSE 0 END,
        similarity(${channel.displayName}, ${q})
      )`),
    )
    .limit(limit);
  return rows;
}

/**
 * Every channel id the query matches — unbounded, unlike `searchChannels`,
 * because this feeds the stream/clip filters rather than a rendered list.
 * Safe to leave uncapped: the roster is a few hundred rows at most.
 */
async function matchingChannelIds(q: string): Promise<string[]> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.matchingChannelIds(q);
  const db = getDb();
  const rows = await db
    .select({ id: channel.id })
    .from(channel)
    .where(and(visibleChannel, channelMatchClause(q)));
  return rows.map((r) => r.id);
}

// ─── Categories ──────────────────────────────────────────────────────────────

/**
 * Category suggestions for a query: the static vocabulary (curated game slugs
 * + stream types) unioned with free-form game names the classifier has
 * actually written, so "monster hunter" surfaces "Monster Hunter Wilds" and
 * "Monster Hunter World: Iceborne" as distinct browsable categories.
 *
 * Case variants are folded — the classifier emits both "Valorant" and
 * "VALORANT" — keeping the most frequently written spelling as the label.
 *
 * `mergeCategoryHits` owns the union so this section and the header/⌘K
 * autocomplete list the same categories in the same order. It also collapses
 * the curated-slug-vs-classifier-name duplicate that used to render "Apex
 * Legends" twice for a query of "apex".
 */
async function searchCategories(q: string, limit = 10): Promise<CategoryHit[]> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchCategories(q, limit);
  const db = getDb();
  const like = likePattern(q);
  const rows = await db
    .select({
      // mode() picks the most common casing rather than an arbitrary one.
      label: sql<string>`mode() WITHIN GROUP (ORDER BY ${streamClassification.gameCanonical})`,
      count: sql<number>`COUNT(*)::int`,
    })
    .from(streamClassification)
    .innerJoin(stream, eq(stream.id, streamClassification.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(
      and(
        visibleStream,
        isNotNull(streamClassification.gameCanonical),
        // Literal substring OR anything the kana/romaji aliases resolve to.
        or(sql`${streamClassification.gameCanonical} ILIKE ${like}`, ...gameAliasArms(q))!,
      ),
    )
    .groupBy(sql`lower(${streamClassification.gameCanonical})`)
    .orderBy(desc(sql`COUNT(*)`))
    .limit(limit);

  return mergeCategoryHits(
    q,
    rows.map((r) => ({ label: r.label ?? '', count: Number(r.count) })),
    limit,
  );
}

// ─── Streams ─────────────────────────────────────────────────────────────────

export interface SearchStreamHit {
  id: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  status: StreamStatus;
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channelSlug: string;
  channelDisplayName: string;
  channelAvatarUrl: string | null;
  /** True for a YouTube members-only stream. Present only when true, and only
   *  from the native D1 store (`lib/search/d1-store.ts`); read it as `=== true`. */
  isMembersOnly?: boolean;
  /** True for a YouTube archive made private or removed. Same rules as `isMembersOnly`. */
  archiveUnavailable?: boolean;
}

const streamHitSelect = {
  id: stream.id,
  platform: stream.platform,
  platformVideoId: stream.platformVideoId,
  title: stream.title,
  status: stream.status,
  scheduledStartAt: stream.scheduledStartAt,
  actualStartAt: stream.actualStartAt,
  actualEndAt: stream.actualEndAt,
  thumbnailUrl: stream.thumbnailUrl,
  concurrentViewers: stream.concurrentViewers,
  channelSlug: channel.slug,
  channelDisplayName: channel.displayName,
  channelAvatarUrl: channel.avatarUrl,
};

/**
 * What makes a stream a hit. Four arms, OR'd:
 *   • its title (substring, plus a trigram arm for typo tolerance)
 *   • its channel (name / slug / alias / agency — see `channelMatchClause`)
 *   • its classification (free-form game name, or a stream type reached
 *     through the alias table — this is what makes 雑談 a working query)
 *   • its ingest-time topic slug, for an exact slug query like "apex"
 *
 * Requires `channel` INNER JOINed and `streamClassification` LEFT JOINed.
 */
function streamMatchClause(q: string, channelIds: string[]): SQL {
  const like = likePattern(q);
  const types = suggestCategories(q)
    .filter((c) => c.kind === 'type')
    .flatMap((c) => (c.value === 'freechat' ? [] : [c.value]));
  const arms: Array<SQL | undefined> = [
    sql`${stream.title} ILIKE ${like}`,
    sql`${stream.title} % ${q}`,
    sql`${streamClassification.gameCanonical} ILIKE ${like}`,
    eq(stream.topicSlug, q.trim().toLowerCase()),
    // モンハン / エペ / あつ森 reach the streams themselves, not just the
    // category chip — otherwise a kana query lists a category to click and
    // an empty stream section underneath it.
    ...gameAliasArms(q),
  ];
  if (channelIds.length > 0) arms.push(inArray(stream.channelId, channelIds));
  if (types.length > 0) {
    // Same free-chat carve-out as `buildCategoryCondition`: those rooms are
    // classified `chat` but are フリーチャット, not 雑談, and they're the bulk
    // of far-future scheduled rows — left in, a 雑談 search opens with a dozen
    // placeholder rooms dated 2027.
    arms.push(
      and(
        inArray(streamClassification.streamType, types),
        notFreeChatTopicSql,
      ),
    );
  }
  return or(...arms)!;
}

/** Live + upcoming hits. Unpaginated — these buckets are inherently small. */
async function searchCurrentStreams(
  q: string,
  channelIds: string[],
  limit = 60,
): Promise<SearchStreamHit[]> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchCurrentStreams(q, channelIds, limit);
  const db = getDb();
  return db
    .select(streamHitSelect)
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
    .where(
      and(
        visibleStream,
        inArray(stream.status, ['live', 'scheduled']),
        streamMatchClause(q, channelIds),
      ),
    )
    // Live first, then by audience, then by how soon it starts.
    // NULLS LAST is explicit: Postgres sorts NULLs first under DESC, so a
    // stream whose viewer count hasn't been polled yet would otherwise
    // outrank every stream that has one.
    .orderBy(
      sql`(${stream.status} = 'live') DESC`,
      sql`${stream.concurrentViewers} DESC NULLS LAST`,
      asc(stream.scheduledStartAt),
    )
    .limit(limit);
}

/**
 * Typeahead suggestions for the header dropdown. Same match arms as the
 * results page — so a query that will produce archives on `/search` doesn't
 * come back empty in the dropdown — but ranked for "what can I open right
 * now": live first, then relevance, then recency.
 *
 * Resolves its own channel ids: the dropdown fires per keystroke and has no
 * surrounding request to share the lookup with.
 *
 * `statuses` narrows the bucket. The ⌘K palette passes live+scheduled because
 * it's a "jump to something I can watch now" surface; the header dropdown
 * leaves it open so archives are reachable.
 */
export async function searchStreamSuggestions(
  q: string,
  limit = 8,
  statuses?: readonly StreamStatus[],
): Promise<SearchStreamHit[]> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchStreamSuggestions(q, limit, statuses);
  const db = getDb();
  const like = likePattern(q);
  const channelIds = await matchingChannelIds(q);
  return db
    .select(streamHitSelect)
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
    .where(
      and(
        visibleStream,
        statuses && statuses.length > 0 ? inArray(stream.status, [...statuses]) : undefined,
        streamMatchClause(q, channelIds),
      ),
    )
    .orderBy(
      sql`(${stream.status} = 'live') DESC`,
      desc(sql`GREATEST(
        CASE WHEN ${stream.title} ILIKE ${like} THEN 0.9 ELSE 0 END,
        similarity(${stream.title}, ${q})
      )`),
      desc(
        sql`COALESCE(${stream.actualStartAt}, ${stream.scheduledStartAt}, ${stream.actualEndAt})`,
      ),
    )
    .limit(limit);
}

interface SearchArchivePage {
  rows: SearchStreamHit[];
  total: number;
}

/**
 * Past-stream hits, newest first, paginated. The one query the old page most
 * needed and did not have.
 *
 * Returns a real total rather than a limit+1 probe (the convention elsewhere
 * in this codebase): the OR across title / channel / classification forces a
 * sequential scan of `stream` regardless, measured at ~88 ms either way, so
 * the count is free — and with results in the thousands, the total is the
 * number that tells a viewer whether paging is worth it.
 */
async function searchArchiveStreams(
  q: string,
  channelIds: string[],
  opts: { limit: number; offset: number },
): Promise<SearchArchivePage> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchArchiveStreams(q, channelIds, opts);
  const db = getDb();
  const where = and(
    eq(stream.status, 'ended'),
    // Un-archived Twitch broadcasts render as dead links; every other archive
    // surface filters them out and so does this one.
    visibleArchiveStream,
    isNotNull(stream.actualEndAt),
    streamMatchClause(q, channelIds),
  );
  const [rows, totals] = await Promise.all([
    db
      .select(streamHitSelect)
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(where)
      .orderBy(desc(stream.actualEndAt))
      .limit(opts.limit)
      .offset(opts.offset),
    db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(where),
  ]);
  return { rows, total: Number(totals[0]?.total ?? 0) };
}

// ─── Songs ───────────────────────────────────────────────────────────────────

export type { SongIndexEntry, SongMatchPage };

/**
 * Song hits — the catalogue behind /songs, which until now had a local `?q=`
 * box on its own page and no path from the site-wide search at all. Typing a
 * song title into the header found karaoke *stream titles* at best, never the
 * song or the list of members who have covered it.
 *
 * Matched in memory against the cached catalogue rather than with ILIKE.
 * That's what makes the Japanese titles reachable: 242 of 313 are Japanese,
 * `song.romanized_title` is populated for exactly none of them, and ILIKE
 * cannot fold hiragana onto katakana — so the SQL route can only find a
 * title typed in the script it happens to be stored in. `matchSongList`
 * normalises both sides instead.
 */
async function searchSongs(
  q: string,
  opts: { limit: number; offset: number },
): Promise<SongMatchPage> {
  const entries = await listSongIndex();
  return matchSongList(entries, q, opts);
}

// ─── Clips ───────────────────────────────────────────────────────────────────

export interface SearchClipHit {
  id: string;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isShort: boolean;
  publishedAt: Date | null;
  clipChannelId: string;
  clipChannelName: string | null;
  clipChannelAvatarUrl: string | null;
}

/** Clip hits preserve title, clipper-name and tagged-talent matches. */
export async function searchClips(
  q: string,
  channelIds: string[],
  opts: { limit: number; offset: number },
): Promise<{ rows: SearchClipHit[]; hasNext: boolean; total: number }> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchClips(q, channelIds, opts);
  const db = getDb();
  const like = likePattern(q);
  const where = and(visibleClip, clipMatchPredicate(q, like, channelIds));
  const rows = await db
    .select({
      total: sql<number>`count(*) over()::int`,
      id: clipVideo.id,
      platformVideoId: clipVideo.platformVideoId,
      title: clipVideo.title,
      thumbnailUrl: clipVideo.thumbnailUrl,
      durationSeconds: clipVideo.durationSeconds,
      isShort: clipVideo.isShort,
      publishedAt: clipVideo.publishedAt,
      clipChannelId: clipChannel.id,
      clipChannelName: clipChannel.displayName,
      clipChannelAvatarUrl: clipChannel.avatarUrl,
    })
    .from(clipVideo)
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .where(where)
    .orderBy(desc(clipVideo.publishedAt), desc(clipVideo.id))
    .limit(opts.limit)
    .offset(opts.offset);
  const total = rows[0]?.total ?? (opts.offset > 0 ? (await db
    .select({ total: sql<number>`count(*)::int` }).from(clipVideo)
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .where(where))[0]?.total ?? 0 : 0);
  return { rows, total, hasNext: opts.offset + opts.limit < total };
}

export interface SearchClipChannelHit {
  id: string;
  platformChannelId: string;
  displayName: string | null;
  avatarUrl: string | null;
  platformHandle: string | null;
  clipCount: number;
}

/**
 * Clipper (切り抜き channel) hits. Ordered by catalogue size — a clipper with
 * 800 clips is a more useful answer than one with 2, and neither name
 * similarity nor upload recency captures that.
 */
async function searchClipChannels(
  q: string,
  limit = 12,
): Promise<SearchClipChannelHit[]> {
  const native = getNativeWebStore(createD1SearchStore);
  if (native) return native.searchClipChannels(q, limit);
  const db = getDb();
  const like = likePattern(q);
  const rows = await db
    .select({
      id: clipChannel.id,
      platformChannelId: clipChannel.platformChannelId,
      displayName: clipChannel.displayName,
      avatarUrl: clipChannel.avatarUrl,
      platformHandle: clipChannel.platformHandle,
      clipCount: sql<number>`COUNT(${clipVideo.id})::int`,
    })
    .from(clipChannel)
    .leftJoin(
      clipVideo,
      and(eq(clipVideo.clipChannelId, clipChannel.id), eq(clipVideo.status, 'visible')),
    )
    .where(
      and(
        eq(clipChannel.reviewStatus, 'approved'),
        or(
          sql`${clipChannel.displayName} ILIKE ${like}`,
          sql`${clipChannel.displayName} % ${q}`,
          sql`${clipChannel.platformHandle} ILIKE ${like}`,
        )!,
      ),
    )
    .groupBy(
      clipChannel.id,
      clipChannel.platformChannelId,
      clipChannel.displayName,
      clipChannel.avatarUrl,
      clipChannel.platformHandle,
    )
    .orderBy(desc(sql`COUNT(${clipVideo.id})`))
    .limit(limit);
  return rows.map((r) => ({ ...r, clipCount: Number(r.clipCount) }));
}

// ─── Orchestration ───────────────────────────────────────────────────────────

// The tab list lives in a dependency-free module the Workers entry shares.
export { isSearchTab, type SearchTab } from './tabs';

/** Rows per page in a focused tab. `all` shows a shorter preview slice. */
export const SEARCH_PAGE_SIZE = 24;
const SEARCH_PREVIEW_SIZE = 6;

interface SearchResults {
  channels: SearchChannelHit[];
  categories: CategoryHit[];
  live: SearchStreamHit[];
  upcoming: SearchStreamHit[];
  archive: SearchArchivePage;
  songs: SongMatchPage;
  clips: { rows: SearchClipHit[]; hasNext: boolean; total: number };
  clipChannels: SearchClipChannelHit[];
  /** Group label when an agency alias ("vspo", "hololive") expanded the query. */
  aliasLabel: string | null;
}

/**
 * Run the sections a given tab needs, concurrently.
 *
 * The `all` tab runs everything (eight queries, all independent) but asks each
 * for a preview slice. A focused tab runs only its own section at full page
 * size, so paging deep into 3,000 archives doesn't also re-run the clip and
 * category queries on every page turn.
 */
export async function runSearch(
  q: string,
  opts: { tab: SearchTab; page: number },
): Promise<SearchResults> {
  const { tab, page } = opts;
  const want = (t: SearchTab) => tab === 'all' || tab === t;
  const size = tab === 'all' ? SEARCH_PREVIEW_SIZE : SEARCH_PAGE_SIZE;
  const offset = tab === 'all' ? 0 : (page - 1) * SEARCH_PAGE_SIZE;

  const empty = <T,>(v: T) => Promise.resolve(v);
  // Channel ids are needed by the stream and clip arms, so they're resolved
  // once up front rather than per-section.
  const channelIds = await matchingChannelIds(q);

  const [channels, categories, current, archive, songs, clips, clipChannels] =
    await Promise.all([
    want('channels')
      ? searchChannels(q, tab === 'all' ? 8 : 60)
      : empty<SearchChannelHit[]>([]),
    // Categories ride along with the default view only — they're a navigation
    // aid, not a paginated result set.
    tab === 'all' || tab === 'streams'
      ? searchCategories(q)
      : empty<CategoryHit[]>([]),
    want('streams') ? searchCurrentStreams(q, channelIds) : empty<SearchStreamHit[]>([]),
    want('archive')
      ? searchArchiveStreams(q, channelIds, { limit: size, offset })
      : empty<SearchArchivePage>({ rows: [], total: 0 }),
    want('songs')
      ? searchSongs(q, { limit: size, offset })
      : empty<SongMatchPage>({ rows: [], total: 0 }),
    want('clips')
      ? searchClips(q, channelIds, { limit: size, offset })
      : empty<{ rows: SearchClipHit[]; hasNext: boolean; total: number }>({ rows: [], hasNext: false, total: 0 }),
    want('clippers')
      ? searchClipChannels(q, tab === 'all' ? 4 : 40)
      : empty<SearchClipChannelHit[]>([]),
    ]);

  // Split live/upcoming here rather than in SQL so the boundary matches the
  // card's own `deriveStreamDisplayState` — a scheduled stream that's overdue
  // reads as "waiting for streamer" and belongs with the live ones.
  const live: SearchStreamHit[] = [];
  const upcoming: SearchStreamHit[] = [];
  for (const s of current) {
    const state = deriveStreamDisplayState(s);
    if (state === 'live' || state === 'starting-soon' || state === 'waiting') live.push(s);
    else upcoming.push(s);
  }

  return {
    channels,
    categories,
    live,
    upcoming,
    archive,
    songs,
    clips,
    clipChannels,
    aliasLabel: expandAliasesToTeams(q).label,
  };
}
