/**
 * Read-side Drizzle queries for 切り抜き / clips. Pure data layer; never
 * imports React or Next components so it can be reused from Server Actions,
 * route handlers and server components alike.
 *
 * ─── Why per-user filtering is NOT done here ───────────────────────────────
 *
 * Public list queries below are user-agnostic and therefore cacheable/shared. The
 * signed-in user's favourite and blocked id sets are fetched separately
 * (`getUserClipState`) and applied in the browser.
 *
 * The alternative — a per-user anti-join in SQL — would make every clips
 * surface dynamic and uncacheable for a feature whose entire content is
 * identical for all viewers. At these volumes (hundreds of ids per user) the
 * client-side filter is cheap, and anonymous visitors keep a fully static
 * page. Explicit favorites mode applies ownership and blocks before pagination.
 */
import { readPage } from '@/lib/pagination';
import { cachedQuery } from '@/lib/cached-query';
import {
  getDb,
  channel,
  clipChannel,
  clipVideo,
  clipVideoTalent,
  stream,
  userClipFavorite,
  userClipBlock,
  userClipChannelBlock,
  eq,
  and,
  ne,
  desc,
  asc,
  inArray,
  sql,
  visibleChannel,
  visibleClip,
  type ClipLanguage,
} from '@tsukimi/db';
import { clipLanguageIn, getViewerFacingClipLanguage } from './language';
import { clipRangeDays, type ClipRangeParam } from './filters';

export interface ClipCardRow {
  id: string;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isShort: boolean;
  /**
   * `unstable_cache` JSON-serializes dates on cache hits. Card consumers cross
   * that boundary, so the runtime value can be an ISO string even though a
   * direct Drizzle query returns a Date.
   */
  publishedAt: Date | string | null;
  language: ClipLanguage | null;
  /**
   * Lifetime views. Null means we have no trustworthy number — the clip has
   * not been through a refresh pass yet, or the uploader hides the counter —
   * and the card omits the segment rather than rendering a false 0.
   */
  clipChannel: {
    id: string;
    displayName: string | null;
    avatarUrl: string | null;
    platformChannelId: string;
  };
  /** Where the clip came from. Null when the source stream predates our archive. */
  source: {
    streamId: string;
    platform: string;
    platformVideoId: string;
    title: string;
  } | null;
  /** Talents in the clip, for the chips on the card. */
  talents: Array<{ id: string; slug: string; displayName: string; avatarUrl: string | null }>;
}

interface ClipFeedFilters {
  /** Stable cache-key token; evaluate the rolling cutoff only when SQL runs. */
  range?: ClipRangeParam;
  year?: number | null;
  from?: string | null;
  to?: string | null;
  talentSlugs?: readonly string[];
  /** Empty/undefined = all languages. */
  languages?: readonly ClipLanguage[];
  /**
   * Restrict to clips featuring this roster talent, keyed by the SLUG the URL
   * already carries — not a uuid.
   *
   * The page used to resolve slug → uuid in its own query before it could even
   * start this one, which put a serial round trip in front of every
   * `?talent=`-filtered render. Joining `channel` inside the EXISTS costs
   * nothing (the planner resolves the slug to one id through
   * `channel_slug_idx` and produces a plan identical to the uuid version) and
   * lets the whole page fan out in one Promise.all.
   *
   * An unknown slug simply matches no clips, which is the same "explicit match
   * nothing" the uuid lookup produced for an unresolvable slug.
   */
  talentSlug?: string | null;
  /** undefined = both; true = only Shorts; false = exclude Shorts. */
  shorts?: boolean;
}

interface ClipFeedPage {
  clips: ClipCardRow[];
  /** True when a further page exists. */
  hasNext: boolean;
}

interface IndexedClipFeedPage extends ClipFeedPage {
  total: number;
}

const DEFAULT_PAGE_SIZE = 24;

function clipDateCondition(filters: ClipFeedFilters) {
  if (filters.from && filters.to) return sql`${clipVideo.publishedAt} >= ${filters.from}::date AT TIME ZONE 'UTC'
    AND ${clipVideo.publishedAt} < (${filters.to}::date + interval '1 day') AT TIME ZONE 'UTC'`;
  if (filters.year) return sql`${clipVideo.publishedAt} >= ${`${filters.year}-01-01T00:00:00Z`}::timestamptz
    AND ${clipVideo.publishedAt} < ${`${filters.year + 1}-01-01T00:00:00Z`}::timestamptz`;
  const days = clipRangeDays(filters.range ?? 'all');
  return days === undefined ? undefined
    : sql`${clipVideo.publishedAt} >= now() - ${days} * interval '1 day'`;
}

function clipMemberCondition(filters: ClipFeedFilters) {
  const slugs = filters.talentSlugs ?? (filters.talentSlug ? [filters.talentSlug] : []);
  return slugs.length ? sql`EXISTS (
    SELECT 1 FROM ${clipVideoTalent} JOIN ${channel} ON ${channel.id} = ${clipVideoTalent.channelId}
    WHERE ${clipVideoTalent.clipVideoId} = ${clipVideo.id} AND ${inArray(channel.slug, [...slugs])}
  )` : undefined;
}

/** Private favorites mode only. Public feeds retain their shared cache.
 * Filters/blocks precede both the count and pagination; no whole-library fetch. */
export function favoriteClipCondition(userId: string) {
  return and(visibleClip, eq(userClipFavorite.userId, userId), sql`NOT EXISTS (
    SELECT 1 FROM ${userClipBlock} WHERE ${userClipBlock.userId} = ${userId}
      AND ${userClipBlock.clipVideoId} = ${clipVideo.id}
  )`, sql`NOT EXISTS (
    SELECT 1 FROM ${userClipChannelBlock} WHERE ${userClipChannelBlock.userId} = ${userId}
      AND ${userClipChannelBlock.clipChannelId} = ${clipVideo.clipChannelId}
  )`)!;
}

export async function listFavoriteClips(
  userId: string,
  filters: ClipFeedFilters = {},
  page = 1,
): Promise<IndexedClipFeedPage> {
  const conditions = [favoriteClipCondition(userId)];
  const dateCondition = clipDateCondition(filters);
  if (dateCondition) conditions.push(dateCondition);
  if (filters.languages?.length) conditions.push(clipLanguageIn(filters.languages));
  if (filters.shorts !== undefined) conditions.push(eq(clipVideo.isShort, filters.shorts));
  const memberCondition = clipMemberCondition(filters);
  if (memberCondition) conditions.push(memberCondition);
  const boundedPage = readPage(String(page));
  const rows = await getDb().select({ ...selectClipCard(), total: sql<number>`count(*) over()::int` }).from(userClipFavorite)
    .innerJoin(clipVideo, eq(clipVideo.id, userClipFavorite.clipVideoId))
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .leftJoin(stream, and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)))
    .where(and(...conditions))
    .orderBy(asc(userClipFavorite.displayOrder), asc(userClipFavorite.id))
    .limit(DEFAULT_PAGE_SIZE).offset((boundedPage - 1) * DEFAULT_PAGE_SIZE);
  const total = rows[0]?.total ?? (boundedPage > 1 ? (await getDb()
    .select({ total: sql<number>`count(*)::int` }).from(userClipFavorite)
    .innerJoin(clipVideo, eq(clipVideo.id, userClipFavorite.clipVideoId))
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .where(and(...conditions)))[0]?.total ?? 0 : 0);
  return {
    // ClipCard does not display talent chips. Keep this private reader lean.
    clips: rows.slice(0, DEFAULT_PAGE_SIZE).map((row) => toCardRow(row, [])),
    hasNext: boundedPage * DEFAULT_PAGE_SIZE < total,
    total,
  };
}

// `visibleClip` (the "only approved clippers' visible clips are public" rule)
// is imported from @tsukimi/db's visibility module so clips share one
// visibility seam with streams and channels.

/** Shared select shape — one query, two left joins, no per-card lookups. */
function selectClipCard() {
  return {
    id: clipVideo.id,
    platformVideoId: clipVideo.platformVideoId,
    title: clipVideo.title,
    thumbnailUrl: clipVideo.thumbnailUrl,
    durationSeconds: clipVideo.durationSeconds,
    isShort: clipVideo.isShort,
    publishedAt: clipVideo.publishedAt,
    legacyVideoLanguage: clipVideo.language,
    channelLanguage: clipChannel.language,
    clipChannelId: clipChannel.id,
    clipChannelName: clipChannel.displayName,
    clipChannelAvatar: clipChannel.avatarUrl,
    clipChannelPlatformId: clipChannel.platformChannelId,
    sourceStreamId: stream.id,
    sourceStreamPlatform: stream.platform,
    sourceStreamVideoId: stream.platformVideoId,
    sourceStreamTitle: stream.title,
  };
}

/**
 * Hydrate talent chips for a page of clips in ONE query.
 *
 * Doing this per card would be a textbook N+1 — 24 cards, 24 round-trips.
 */
async function attachTalents(
  rows: Array<{ id: string }>,
): Promise<Map<string, ClipCardRow['talents']>> {
  const out = new Map<string, ClipCardRow['talents']>();
  if (rows.length === 0) return out;
  const db = getDb();
  const talentRows = await db
    .select({
      clipVideoId: clipVideoTalent.clipVideoId,
      id: channel.id,
      slug: channel.slug,
      displayName: channel.displayName,
      avatarUrl: channel.avatarUrl,
      isPrimary: clipVideoTalent.isPrimary,
    })
    .from(clipVideoTalent)
    .innerJoin(channel, eq(channel.id, clipVideoTalent.channelId))
    .where(
      inArray(
        clipVideoTalent.clipVideoId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(desc(clipVideoTalent.isPrimary));

  for (const t of talentRows) {
    const list = out.get(t.clipVideoId) ?? [];
    list.push({ id: t.id, slug: t.slug, displayName: t.displayName, avatarUrl: t.avatarUrl });
    out.set(t.clipVideoId, list);
  }
  return out;
}

/**
 * Row shape produced by `selectClipCard()`. Written out rather than inferred
 * because all four call sites share it and Drizzle gives it no nameable type.
 * The `sourceStream*` fields are nullable — they come from a LEFT JOIN that
 * also drops hidden streams.
 */
interface ClipCardSelectRow {
  id: string;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isShort: boolean;
  publishedAt: Date | null;
  legacyVideoLanguage: ClipLanguage | null;
  channelLanguage: ClipLanguage | null;
  clipChannelId: string;
  clipChannelName: string | null;
  clipChannelAvatar: string | null;
  clipChannelPlatformId: string;
  sourceStreamId: string | null;
  sourceStreamPlatform: string | null;
  sourceStreamVideoId: string | null;
  sourceStreamTitle: string | null;
}

function toCardRow(r: ClipCardSelectRow, talents: ClipCardRow['talents']): ClipCardRow {
  return {
    id: r.id,
    platformVideoId: r.platformVideoId,
    title: r.title,
    thumbnailUrl: r.thumbnailUrl,
    durationSeconds: r.durationSeconds,
    isShort: r.isShort,
    publishedAt: r.publishedAt,
    language: getViewerFacingClipLanguage(r.channelLanguage, r.legacyVideoLanguage),
    clipChannel: {
      id: r.clipChannelId,
      displayName: r.clipChannelName,
      avatarUrl: r.clipChannelAvatar,
      platformChannelId: r.clipChannelPlatformId,
    },
    source:
      r.sourceStreamId && r.sourceStreamPlatform && r.sourceStreamVideoId
        ? {
            streamId: r.sourceStreamId,
            platform: r.sourceStreamPlatform,
            platformVideoId: r.sourceStreamVideoId,
            title: r.sourceStreamTitle ?? '',
          }
        : null,
    talents,
  };
}

/**
 * The global /clips feed.
 *
 * Reverse-chronological only. Popularity sort would need a view-count refresh
 * job and would make the cached page stale in a way recency doesn't.
 *
 * Cached for the same reason `listClipsForStream` is: the result is identical
 * for every viewer (per-user hiding happens in the browser — see this file's
 * header), and it changes only when the worker ingests. The cache key is the
 * whole filter set, so each language/Shorts/talent/page combination gets its
 * own entry and a filter click either hits a warm one or pays the query once.
 *
 * `revalidate` and the `clips` tag match the other clip readers, so an ingest
 * push invalidates the feed and the rail together rather than leaving the two
 * disagreeing about which clips exist.
 */
export const listClips = cachedQuery(
  async (
    filters: ClipFeedFilters = {},
    options: { limit?: number; offset?: number } = {},
  ): Promise<IndexedClipFeedPage> => {
    const db = getDb();
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_SIZE, 1), 60);
    const offset = Math.max(options.offset ?? 0, 0);

    const conditions = [visibleClip];
    const dateCondition = clipDateCondition(filters);
    if (dateCondition) conditions.push(dateCondition);

    if (filters.languages && filters.languages.length > 0) {
      conditions.push(clipLanguageIn(filters.languages));
    }

    if (filters.shorts === true) conditions.push(eq(clipVideo.isShort, true));
    if (filters.shorts === false) conditions.push(eq(clipVideo.isShort, false));

    const memberCondition = clipMemberCondition(filters);
    if (memberCondition) conditions.push(memberCondition);

    // Count and paginate narrow clip IDs before loading card/source details.
    // Joining source streams ahead of WindowAgg made every page decorate the
    // entire matching catalogue (and spool its text), even for just 24 cards.
    // Keep both parts in one statement so count and cards share a snapshot.
    const page = db
      .select({ id: clipVideo.id, total: sql<number>`count(*) over()::int`.as('total') })
      .from(clipVideo)
      .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
      .where(and(...conditions))
      .orderBy(desc(clipVideo.publishedAt), desc(clipVideo.id))
      .limit(limit)
      .offset(offset)
      .as('clip_page');

    const rows = await db
      .select({ ...selectClipCard(), total: page.total })
      .from(page)
      .innerJoin(clipVideo, eq(clipVideo.id, page.id))
      .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
      .leftJoin(
        stream,
        // The is_hidden guard belongs in the JOIN, not a WHERE: a hidden source
        // stream must leave `source` null (so the card drops its back-link)
        // rather than dropping the clip itself. Without it the card renders a
        // "View source stream" link straight into a 404, since the watch page
        // refuses hidden streams.
        and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)),
      )
      .orderBy(desc(clipVideo.publishedAt), desc(clipVideo.id));

    const total = rows[0]?.total ?? (offset > 0 ? (await db
      .select({ total: sql<number>`count(*)::int` }).from(clipVideo)
      .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
      .where(and(...conditions)))[0]?.total ?? 0 : 0);
    const talents = await attachTalents(rows);

    return {
      clips: rows.map((r) => toCardRow(r, talents.get(r.id) ?? [])),
      hasNext: offset + limit < total,
      total,
    };
  },
  ['clips-feed'],
  { tags: ['clips'], revalidate: 300 },
);

/**
 * Clips of one specific stream — the watch-page panel.
 *
 * Cached because it's read on every watch-page render and changes only when
 * the worker ingests. Tagged `clips` so the ingest push invalidates it.
 */
export const listClipsForStream = cachedQuery(
  async (
    streamId: string,
    options: { limit?: number; languages?: readonly ClipLanguage[] } = {},
  ): Promise<ClipCardRow[]> => {
    const db = getDb();
    const limit = Math.min(Math.max(options.limit ?? 60, 1), 60);
    const conditions = [visibleClip, eq(clipVideo.sourceStreamId, streamId)];

    if (options.languages && options.languages.length > 0) {
      conditions.push(clipLanguageIn(options.languages));
    }

    const rows = await db
      .select(selectClipCard())
      .from(clipVideo)
      .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
      .leftJoin(
      stream,
      // The is_hidden guard belongs in the JOIN, not a WHERE: a hidden source
      // stream must leave `source` null (so the card drops its back-link)
      // rather than dropping the clip itself. Without it the card renders a
      // "View source stream" link straight into a 404, since the watch page
      // refuses hidden streams.
      and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)),
    )
      .where(and(...conditions))
      .orderBy(desc(clipVideo.publishedAt), desc(clipVideo.id))
      .limit(limit);

    const talents = await attachTalents(rows);
    return rows.map((r) => toCardRow(r, talents.get(r.id) ?? []));
  },
  ['clips-for-stream'],
  { tags: ['clips'], revalidate: 300 },
);

/**
 * Clips featuring one talent — the channel-page tab.
 *
 * Goes through `clip_video_talent` rather than `source_channel_id` so a clip
 * of talent A guesting on talent B's stream appears on BOTH tabs. Filtering on
 * `source_channel_id` alone would silently drop every collab clip from the
 * guest's page.
 */
export async function listClipsForTalent(
  channelId: string,
  options: { limit?: number; offset?: number; languages?: readonly ClipLanguage[] } = {},
): Promise<ClipFeedPage> {
  const db = getDb();
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_SIZE, 1), 60);
  const offset = Math.max(options.offset ?? 0, 0);

  const conditions = [
    visibleClip,
    sql`EXISTS (
      SELECT 1 FROM ${clipVideoTalent}
      WHERE ${clipVideoTalent.clipVideoId} = ${clipVideo.id}
        AND ${clipVideoTalent.channelId} = ${channelId}::uuid
    )`,
  ];

  if (options.languages && options.languages.length > 0) {
    conditions.push(clipLanguageIn(options.languages));
  }

  const rows = await db
    .select(selectClipCard())
    .from(clipVideo)
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .leftJoin(
      stream,
      // The is_hidden guard belongs in the JOIN, not a WHERE: a hidden source
      // stream must leave `source` null (so the card drops its back-link)
      // rather than dropping the clip itself. Without it the card renders a
      // "View source stream" link straight into a 404, since the watch page
      // refuses hidden streams.
      and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)),
    )
    .where(and(...conditions))
    .orderBy(desc(clipVideo.publishedAt), desc(clipVideo.id))
    .limit(limit + 1)
    .offset(offset);

  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;
  const talents = await attachTalents(page);

  return {
    clips: page.map((r) => toCardRow(r, talents.get(r.id) ?? [])),
    hasNext,
  };
}

export interface UserClipState {
  favoriteIds: string[];
  blockedClipIds: string[];
  blockedChannelIds: string[];
}

/**
 * The signed-in user's clip state, shipped to the client so the shared,
 * cacheable feed can be filtered in the browser. Three small queries in
 * parallel; each returns id lists only.
 */
export async function getUserClipState(userId: string): Promise<UserClipState> {
  const db = getDb();
  const [favorites, blockedClips, blockedChannels] = await Promise.all([
    db
      .select({ clipVideoId: userClipFavorite.clipVideoId })
      .from(userClipFavorite)
      .where(eq(userClipFavorite.userId, userId)),
    db
      .select({ clipVideoId: userClipBlock.clipVideoId })
      .from(userClipBlock)
      .where(eq(userClipBlock.userId, userId)),
    db
      .select({ clipChannelId: userClipChannelBlock.clipChannelId })
      .from(userClipChannelBlock)
      .where(eq(userClipChannelBlock.userId, userId)),
  ]);

  return {
    favoriteIds: favorites.map((r) => r.clipVideoId),
    blockedClipIds: blockedClips.map((r) => r.clipVideoId),
    blockedChannelIds: blockedChannels.map((r) => r.clipChannelId),
  };
}

export interface ClipTalentOption {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
}

/**
 * Roster talents that actually have clips — populates the talent filter.
 *
 * Includes `avatarUrl` because the filter renders as a scrollable avatar rail
 * rather than a wall of name chips: with a 33-member roster the text version
 * wraps into several rows and swamps the feed it is supposed to filter.
 *
 * Ordered by debut date, matching `listChannels` (streams/queries.ts) and the
 * /channels directory — so the rail reads in the roster's canonical order
 * (花芽すみれ first) rather than by clip volume, which reshuffles itself every
 * time the poll runs.
 *
 * ─── Why this is a semi-join and not a GROUP BY ────────────────────────────
 *
 * The obvious shape — join clip_video_talent → clip_video → clip_channel and
 * GROUP BY the talent — was the slowest query on the whole clips surface:
 * 2.75s mean, 6.3s worst case in production over 78 days. Postgres cannot use
 * an index for it, so it SEQ SCANS all of clip_video (~86MB of heap, most of
 * it `description` text this query never reads), hash-joins ~50k
 * clip_video_talent rows against it, and aggregates all of that down to 33
 * output rows.
 *
 * That cost lands on the critical path: /clips awaits this in the same
 * Promise.all as the feed itself, so the page could never render faster than
 * the rail. Worse, past 5s `cachedQuery`'s soft deadline gave up on the data
 * cache and ran the query a SECOND time — the 11-second page loads.
 *
 * EXISTS asks the question the rail actually has ("does this talent have any
 * visible clip?") instead of building every row and counting. It drives off
 * the 33-row channel table and probes clip_video_talent_channel_idx once per
 * talent, stopping at the first match: 2265ms → 70ms, byte-identical output.
 * Keep it a semi-join — adding a clip COUNT to the rail would reintroduce the
 * full scan.
 */
export const listTalentsWithClips = cachedQuery(
  async (): Promise<ClipTalentOption[]> => {
    const db = getDb();
    const rows = await db
      .select({
        id: channel.id,
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
      })
      .from(channel)
      .where(
        and(
          // The EXISTS below gates the CLIP; this gates the TALENT. Without it
          // a channel an admin de-listed keeps its name and avatar in the
          // public /clips filter rail (cached 600s) for as long as any approved
          // clip still tags it, even though it is gone from every other surface.
          visibleChannel,
          sql`EXISTS (
            SELECT 1
            FROM ${clipVideoTalent}
            JOIN ${clipVideo} ON ${clipVideo.id} = ${clipVideoTalent.clipVideoId}
            JOIN ${clipChannel} ON ${clipChannel.id} = ${clipVideo.clipChannelId}
            WHERE ${clipVideoTalent.channelId} = ${channel.id}
              AND ${visibleClip}
          )`,
        ),
      )
      .orderBy(sql`${channel.debutDate} asc nulls last`, channel.displayName);
    return rows;
  },
  ['clips-talents'],
  { tags: ['clips'], revalidate: 600 },
);

export interface ClipWatchData {
  id: string;
  platform: 'youtube';
  platformVideoId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isShort: boolean;
  publishedAt: Date | null;
  licenseNumber: string | null;
  clipChannel: {
    id: string;
    displayName: string | null;
    avatarUrl: string | null;
    platformChannelId: string;
  };
  source: {
    streamId: string;
    platform: string;
    platformVideoId: string;
    title: string;
  } | null;
  talents: Array<{ id: string; slug: string; displayName: string; avatarUrl: string | null }>;
}

/**
 * One clip, for the in-site watch page.
 *
 * Clips play on `/watch/youtube/<clipVideoId>` through the same PlayerSurface
 * as streams — sending viewers off to youtube.com for a clip but keeping them
 * on-site for a stream would be an odd split, and the official embed satisfies
 * the ToS requirement either way.
 *
 * Returns null for anything not publicly visible, so the watch route falls
 * through to its 404 exactly as it does for a hidden stream.
 */
export async function getClipByPlatformId(
  platformVideoId: string,
): Promise<ClipWatchData | null> {
  const db = getDb();
  const rows = await db
    .select({
      ...selectClipCard(),
      description: clipVideo.description,
      licenseNumber: clipVideo.licenseNumber,
    })
    .from(clipVideo)
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .leftJoin(
      stream,
      and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)),
    )
    .where(and(visibleClip, eq(clipVideo.platformVideoId, platformVideoId)))
    .limit(1);

  const r = rows[0];
  if (!r) return null;
  const talents = await attachTalents([{ id: r.id }]);
  const card = toCardRow(r, talents.get(r.id) ?? []);

  return {
    id: card.id,
    platform: 'youtube',
    platformVideoId: card.platformVideoId,
    title: card.title,
    description: r.description,
    thumbnailUrl: card.thumbnailUrl,
    durationSeconds: card.durationSeconds,
    isShort: card.isShort,
    // This query is not cached; retain the real Date required by ClipWatch.
    publishedAt: r.publishedAt,
    licenseNumber: r.licenseNumber,
    clipChannel: card.clipChannel,
    source: card.source,
    talents: card.talents,
  };
}

interface ClipChannelProfile {
  id: string;
  platformChannelId: string;
  platformHandle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  description: string | null;
  language: ClipLanguage | null;
  licenseNumber: string | null;
  clipCount: number;
}

/**
 * One clip channel's profile, for its own page.
 *
 * Clip channels get a page of their own — same shape as a talent's channel
 * page, minus everything stream-shaped (no live rail, no schedule, no
 * playlists), because a clipper only ever has an archive of uploads.
 *
 * Keyed on `platform_channel_id` (the `UC…`) rather than a slug: clip
 * channels have no curated slug and their display names are neither stable
 * nor unique.
 */
export async function getClipChannelProfile(
  platformChannelId: string,
): Promise<ClipChannelProfile | null> {
  const db = getDb();
  const rows = await db
    .select({
      id: clipChannel.id,
      platformChannelId: clipChannel.platformChannelId,
      platformHandle: clipChannel.platformHandle,
      displayName: clipChannel.displayName,
      avatarUrl: clipChannel.avatarUrl,
      description: clipChannel.description,
      language: clipChannel.language,
      licenseNumber: clipChannel.licenseNumber,
    })
    .from(clipChannel)
    .where(
      and(
        eq(clipChannel.platformChannelId, platformChannelId),
        eq(clipChannel.reviewStatus, 'approved'),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  // A plain second query rather than a correlated subquery inside the select:
  // the raw-SQL version rendered as a constant 0, and one extra round-trip on
  // a page that already makes two is not worth the cleverness.
  const counted = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(clipVideo)
    .where(and(eq(clipVideo.clipChannelId, row.id), eq(clipVideo.status, 'visible')));

  return { ...row, clipCount: counted[0]?.n ?? 0 };
}

/** One clip channel's uploads, newest first — the body of its page. */
export async function listClipsForClipChannel(
  clipChannelId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<ClipFeedPage> {
  const db = getDb();
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_SIZE, 1), 60);
  const offset = Math.max(options.offset ?? 0, 0);

  const rows = await db
    .select(selectClipCard())
    .from(clipVideo)
    .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
    .leftJoin(
      stream,
      and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)),
    )
    .where(and(visibleClip, eq(clipVideo.clipChannelId, clipChannelId)))
    .orderBy(desc(clipVideo.publishedAt), desc(clipVideo.id))
    .limit(limit + 1)
    .offset(offset);

  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;
  const talents = await attachTalents(page);
  return { clips: page.map((r) => toCardRow(r, talents.get(r.id) ?? [])), hasNext };
}

/**
 * Other clips cut from the SAME source stream, for the clip watch page's
 * aside — the clip equivalent of "more from this channel" on a stream page.
 *
 * This is the payoff of storing `source_stream_id`: two clippers who cut the
 * same broadcast become discoverable from each other, which no amount of
 * channel-level browsing would surface.
 */
export const listSiblingClips = cachedQuery(
  async (sourceStreamId: string, excludeClipId: string, limit = 8): Promise<ClipCardRow[]> => {
    const db = getDb();
    const rows = await db
      .select(selectClipCard())
      .from(clipVideo)
      .innerJoin(clipChannel, eq(clipChannel.id, clipVideo.clipChannelId))
      .leftJoin(
        stream,
        and(eq(stream.id, clipVideo.sourceStreamId), eq(stream.isHidden, false)),
      )
      .where(
        and(
          visibleClip,
          eq(clipVideo.sourceStreamId, sourceStreamId),
          ne(clipVideo.id, excludeClipId),
        ),
      )
      .orderBy(desc(clipVideo.publishedAt))
      .limit(limit);

    const talents = await attachTalents(rows);
    return rows.map((r) => toCardRow(r, talents.get(r.id) ?? []));
  },
  ['clips-siblings'],
  { tags: ['clips'], revalidate: 300 },
);

/** The source stream itself, as a card for the clip watch page aside. */
export async function getSourceStreamCard(streamId: string): Promise<{
  id: string;
  platform: string;
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  actualStartAt: Date | null;
  channel: { slug: string; displayName: string; avatarUrl: string | null };
} | null> {
  const db = getDb();
  const rows = await db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      actualStartAt: stream.actualStartAt,
      slug: channel.slug,
      displayName: channel.displayName,
      avatarUrl: channel.avatarUrl,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(eq(stream.id, streamId), eq(stream.isHidden, false)))
    .limit(1);

  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    platform: r.platform,
    platformVideoId: r.platformVideoId,
    title: r.title,
    thumbnailUrl: r.thumbnailUrl,
    actualStartAt: r.actualStartAt,
    channel: { slug: r.slug, displayName: r.displayName, avatarUrl: r.avatarUrl },
  };
}
