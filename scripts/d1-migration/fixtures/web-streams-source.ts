/**
 * Read-side Drizzle queries for streams + channels. Pure data layer; never
 * imports from React or Next so it can be reused from API routes, server
 * components, and Server Actions.
 */
import { cachedQuery } from '@/lib/cached-query';
import { getDb, channel, channelPlatformLink, stream, streamClassification, subtitleTrack, streamCollaborator, clipVideo, visibleChannel, visibleStream, visibleArchiveStream, notTwitchSchedulePlaceholder, eq, and, or, gt, gte, lt, lte, desc, asc, sql, inArray, isNull, isNotNull, externalSlotSql } from '@tsukimi/db';
import type { Platform, StreamStatus } from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import type { FeedCursor } from './feed-cursor';
import {
  streamSelect,
  rowToCard,
  type StreamCardRow,
} from './card-projection';
import { notFreeChatTopicSql } from './match-clauses';
import {
  ARCHIVE_DURATION_BOUNDS,
  ARCHIVE_RANGE_DAYS,
  EMPTY_FACET_COUNTS,
  type ArchiveDuration,
  type ArchiveFilterState,
  type ArchiveFlag,
  type ArchiveGameOption,
  type ArchiveSort,
  type CategoryFacetCounts,
  type CategoryFacetMember,
} from './archive-filters';
import { getGameFilterLabel } from './game-filters';
import { isTypeCategory, resolveCategoryStreamTypes } from './categories';
import { summarizePollFreshness, type PollFreshness } from './poll-freshness';
import { getSubtitleKeySets } from '@/lib/subtitles/queries';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { UPCOMING_HORIZON_HOURS } from './horizons';

type FeedCardRow = StreamCardRow & { cursorAt?: string | null };

/**
 * Stamp `hasSubtitles` / `hasSubtitlesPending` onto card rows from the
 * cached subtitle key sets (one round of tiny queries per 5-min window,
 * shared across every list below).
 */
async function withSubtitleFlags(cards: StreamCardRow[]): Promise<StreamCardRow[]> {
  if (cards.length === 0) return cards;
  const sets = await getSubtitleKeySets();
  if (sets.tracks.length === 0 && sets.jobs.length === 0) return cards;
  const tracks = new Set(sets.tracks);
  const jobs = new Set(sets.jobs);
  return cards.map((c) => {
    const key = `${c.platform}:${c.platformVideoId}`;
    if (tracks.has(key)) return { ...c, hasSubtitles: true };
    if (jobs.has(key)) return { ...c, hasSubtitlesPending: true };
    return c;
  });
}

interface ListOpts {
  limit?: number;
  channelIdsFilter?: string[]; // when set, only return streams from these channels
  branchFilter?: 'JP' | 'EN'; // when set, restrict to JP or EN members
  gameFilter?: string;        // when set, restrict to streams whose topic_slug matches
  platformFilter?: Platform;  // when set, restrict to youtube or twitch
  memberSlugsFilter?: string[]; // when set and non-empty, restrict to these channel slugs
}

/**
 * Window that decides which scheduled streams count as "starting soon" and
 * surface in the Live rail alongside actually-live streams. Mirrors
 * IMMINENT_LEAD_MS / LATE_GIVE_UP_MS in @tsukimi/db ingest.ts so the worker's
 * tighter poll cadence and the homepage's Live rail open/close together.
 */
const STARTING_SOON_LEAD_MS = 5 * 60 * 1000;
const WAITING_FOR_STREAMER_GRACE_MS = 90 * 60 * 1000;

export const HOME_FEED_LIMITS = { live: 30, upcoming: 30, recent: 30 } as const;
export const HOME_FEED_HORIZON_HOURS = {
  upcoming: UPCOMING_HORIZON_HOURS,
  recent: 24 * 2,
} as const;

type HomeFeedBucket = keyof typeof HOME_FEED_LIMITS;
export interface HomeFeedSnapshot {
  snapshotAtMs: number;
  live: StreamCardRow[];
  upcoming: StreamCardRow[];
  recent: StreamCardRow[];
}

/**
 * One home render owns one clock and one database snapshot. Separate cached
 * lists can lose a scheduled stream between Upcoming and Live at the five-
 * minute boundary, or between Live and Recent while the worker changes status.
 * Each UNION arm retains its own SQL limit and ordering; the outer order also
 * preserves that order when PostgreSQL combines the arms.
 *
 * A 30s cache keeps the existing Upcoming/Recent cadence. At full buckets this
 * returns at most 180 card rows/minute instead of the separate lists' 240,
 * with one stream query per fill and one shared subtitle decoration.
 */
export const listHomeFeedSnapshot = cachedQuery(
  async (opts: Omit<ListOpts, 'limit'> = {}): Promise<HomeFeedSnapshot> => {
    const snapshotAtMs = Date.now();
    const snapshot: HomeFeedSnapshot = { snapshotAtMs, live: [], upcoming: [], recent: [] };
    if (skipBuildTimeQuery()) return snapshot;
    const db = getDb();
    const startingSoonAt = new Date(snapshotAtMs + STARTING_SOON_LEAD_MS);
    const waitingFromAt = new Date(snapshotAtMs - WAITING_FOR_STREAMER_GRACE_MS);
    const horizon = new Date(snapshotAtMs + HOME_FEED_HORIZON_HOURS.upcoming * 60 * 60 * 1000);
    const recentSince = new Date(snapshotAtMs - HOME_FEED_HORIZON_HOURS.recent * 60 * 60 * 1000);
    const shared = buildSharedFilters(opts);
    const arm = (bucket: HomeFeedBucket, predicate: SQL, order: SQL[]) => db
      .select({
        ...streamSelect,
        bucket: sql<HomeFeedBucket>`${bucket}::text`.as('bucket'),
        position: sql<number>`row_number() over (order by ${sql.join(order, sql`, `)})`.as('position'),
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(predicate, ...shared))
      .orderBy(...order)
      .limit(HOME_FEED_LIMITS[bucket]);

    const rows = await unionAll(
      arm('live', and(
        visibleStream,
        or(
          eq(stream.status, 'live'),
          and(
            eq(stream.status, 'scheduled'),
            gte(stream.scheduledStartAt, waitingFromAt),
            lte(stream.scheduledStartAt, startingSoonAt),
          ),
        ),
      )!, [
        sql`(${stream.status} = 'live') desc`,
        desc(stream.concurrentViewers),
        asc(stream.scheduledStartAt),
        asc(stream.actualStartAt),
        asc(stream.id),
      ]),
      arm('upcoming', and(
        eq(stream.status, 'scheduled'),
        visibleStream,
        gt(stream.scheduledStartAt, startingSoonAt),
        lte(stream.scheduledStartAt, horizon),
      )!, [asc(stream.scheduledStartAt), asc(stream.id)]),
      arm('recent', and(
        eq(stream.status, 'ended'),
        visibleArchiveStream,
        gt(stream.actualEndAt, recentSince),
      )!, [desc(stream.actualEndAt), desc(stream.id)]),
    ).orderBy(asc(sql.identifier('bucket')), asc(sql.identifier('position')));

    const cards = await withSubtitleFlags(rows.map(rowToCard));
    for (let i = 0; i < rows.length; i++) snapshot[rows[i]!.bucket].push(cards[i]!);
    return snapshot;
  },
  ['home-feed-snapshot'],
  { revalidate: 30, tags: ['streams'] },
);

/** Live now or starting within ~5 min (or recently overdue, "waiting for streamer").
 *
 * The worker tightens poll cadence to 30s for the same window so a
 * scheduled→live flip lands here within ~30s instead of the previous
 * ~2 min. Pre-live cards are sorted below actually-live cards so the rail
 * still leads with real concurrent-viewer rankings.
 *
 * Cached 15s. With StreamStatusRefresh ticking on stream-bearing routes plus
 * N concurrent users, this query fires on every render of every feed page.
 * 15s keeps perceived freshness ~equal to the worker's live-poll cadence and
 * collapses cross-request load to a single DB hit per cache window.
 */
export const listLiveStreams = cachedQuery(
  async (opts: ListOpts = {}): Promise<StreamCardRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const limit = opts.limit ?? 24;
    const now = new Date();
    const startingSoonAt = new Date(now.getTime() + STARTING_SOON_LEAD_MS);
    const waitingFromAt = new Date(now.getTime() - WAITING_FOR_STREAMER_GRACE_MS);
    const rows = await db
      .select(streamSelect)
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(
        and(
          visibleStream,
          or(
            eq(stream.status, 'live'),
            and(
              eq(stream.status, 'scheduled'),
              gte(stream.scheduledStartAt, waitingFromAt),
              lte(stream.scheduledStartAt, startingSoonAt),
            ),
          ),
          ...buildSharedFilters(opts),
        ),
      )
      .orderBy(
        // Actually-live streams always lead the rail; pre-live cards trail.
        sql`(${stream.status} = 'live') desc`,
        desc(stream.concurrentViewers),
        asc(stream.scheduledStartAt),
        asc(stream.actualStartAt),
      )
      .limit(limit);
    return withSubtitleFlags(rows.map(rowToCard));
  },
  ['list-live-streams'],
  { revalidate: 15, tags: ['streams'] },
);

/** Upcoming streams within a time window. Ordered by scheduled start. Cached 30s.
 *
 * The "starting soon" band (next ~5 min) is owned by listLiveStreams so the
 * same card never appears in both rails — Upcoming's lower bound is shifted
 * forward by STARTING_SOON_LEAD_MS to match.
 */
export const listUpcomingStreams = cachedQuery(
  async (
    opts: ListOpts & { withinHours?: number; offset?: number; after?: Date; cursor?: FeedCursor; withCursor?: boolean } = {},
  ): Promise<FeedCardRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const limit = opts.limit ?? 24;
    const now = new Date();
    const startingSoonAt = new Date(now.getTime() + STARTING_SOON_LEAD_MS);
    const horizon = new Date(now.getTime() + (opts.withinHours ?? 24) * 60 * 60 * 1000);
    // Legacy Date callers stay supported; compound cursors use the same
    // (timestamp, id) ordering as the result, so tied timestamps cannot skip rows.
    const lowerBound = !opts.cursor && opts.after && opts.after > startingSoonAt ? opts.after : startingSoonAt;
    const rows = await db
      .select({
        ...streamSelect,
        // Replace the existing timestamp projection; no extra SQL column/query.
        // Preserve microseconds for the cursor, then restore Date for card UI.
        scheduledStartAt: sql<string | null>`${stream.scheduledStartAt}::text`,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(
        and(
          eq(stream.status, 'scheduled'),
          visibleStream,
          gt(stream.scheduledStartAt, lowerBound),
          lte(stream.scheduledStartAt, horizon),
          opts.cursor
            ? opts.cursor.id
              ? sql`(${stream.scheduledStartAt}, ${stream.id}) > (${opts.cursor.at}::timestamptz, ${opts.cursor.id}::uuid)`
              : sql`${stream.scheduledStartAt} > ${opts.cursor.at}::timestamptz`
            : undefined,
          ...buildSharedFilters(opts),
        ),
      )
      .orderBy(asc(stream.scheduledStartAt), asc(stream.id))
      .limit(limit)
      .offset(Math.min(600_000, Math.max(0, Math.floor(opts.offset ?? 0))));
    return withSubtitleFlags(rows.map((row) => ({
      ...rowToCard({
        ...row,
        scheduledStartAt: row.scheduledStartAt ? new Date(row.scheduledStartAt) : null,
      }),
      ...(opts.withCursor ? { cursorAt: row.scheduledStartAt } : {}),
    })));
  },
  ['list-upcoming-streams'],
  { revalidate: 30, tags: ['streams'] },
);

/** Recently ended streams. Ordered by end time desc. Cached 30s.
 *
 * Filters on `has_archive = true` so a Twitch broadcast from a channel with
 * VOD archiving disabled doesn't show up as a dead-link card after the
 * stream ends. See packages/db/migrations/0019_stream_has_archive.sql.
 */
export const listRecentStreams = cachedQuery(
  async (
    opts: ListOpts & { withinHours?: number; before?: Date; cursor?: FeedCursor; withCursor?: boolean } = {},
  ): Promise<FeedCardRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const limit = opts.limit ?? 24;
    const since = new Date(Date.now() - (opts.withinHours ?? 24) * 60 * 60 * 1000);
    const filters = [
      eq(stream.status, 'ended'),
      visibleArchiveStream,
      gt(stream.actualEndAt, since),
      ...buildSharedFilters(opts),
    ];
    if (opts.cursor) {
      filters.push(opts.cursor.id
        ? sql`(${stream.actualEndAt}, ${stream.id}) < (${opts.cursor.at}::timestamptz, ${opts.cursor.id}::uuid)`
        : sql`${stream.actualEndAt} < ${opts.cursor.at}::timestamptz`);
    } else if (opts.before) {
      filters.push(lt(stream.actualEndAt, opts.before));
    }
    const rows = await db
      .select({
        ...streamSelect,
        // Replace the existing timestamp projection; no extra SQL column/query.
        // Preserve microseconds for the cursor, then restore Date for card UI.
        actualEndAt: sql<string | null>`${stream.actualEndAt}::text`,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...filters))
      .orderBy(desc(stream.actualEndAt), desc(stream.id))
      .limit(limit);
    return withSubtitleFlags(rows.map((row) => ({
      ...rowToCard({
        ...row,
        actualEndAt: row.actualEndAt ? new Date(row.actualEndAt) : null,
      }),
      ...(opts.withCursor ? { cursorAt: row.actualEndAt } : {}),
    })));
  },
  ['list-recent-streams'],
  { revalidate: 30, tags: ['streams'] },
);

/**
 * How many rows a feed slice matches in total — the number `<CollectionHeader>`
 * prints on `/streams/live` and `/streams/upcoming`.
 *
 * These pages paginate by cursor, so there is no offset arithmetic to derive a
 * total from, and printing the current page's row count (what they used to do)
 * reads as "there are only 24 of these". The predicate is deliberately the
 * same shape as the matching list query — the window bounds and the shared
 * filters — minus the cursor, because the total describes the whole slice
 * rather than the part of it below the cursor.
 *
 * Cached 30s alongside the list queries it mirrors.
 */
export const countFeedStreams = cachedQuery(
  async (
    kind: 'live' | 'recent' | 'upcoming',
    opts: ListOpts & { withinHours?: number } = {},
  ): Promise<number> => {
    if (skipBuildTimeQuery()) return 0;
    const db = getDb();
    const shared = buildSharedFilters(opts);
    const hours = opts.withinHours ?? 24;
    const now = new Date();
    const startingSoonAt = new Date(now.getTime() + STARTING_SOON_LEAD_MS);
    const waitingFromAt = new Date(now.getTime() - WAITING_FOR_STREAMER_GRACE_MS);
    let where: SQL[];
    if (kind === 'live') {
      // Must mirror listLiveStreams' FULL predicate, not just its channel
      // gates: that rail also claims the waiting-for-streamer / starting-soon
      // scheduled band, so counting `status = 'live'` alone renders N cards
      // under a header reading fewer than N whenever a stream starts late.
      where = [
        visibleStream,
        or(
          eq(stream.status, 'live'),
          and(
            eq(stream.status, 'scheduled'),
            gte(stream.scheduledStartAt, waitingFromAt),
            lte(stream.scheduledStartAt, startingSoonAt),
          ),
        )!,
        ...shared,
      ];
    } else if (kind === 'recent') {
      where = [
        eq(stream.status, 'ended'),
        visibleArchiveStream,
        gt(stream.actualEndAt, new Date(now.getTime() - hours * 60 * 60 * 1000)),
        ...shared,
      ];
    } else {
      where = [
        eq(stream.status, 'scheduled'),
        visibleStream,
        // listUpcomingStreams cedes the starting-soon band to the live rail
        // (its lower bound is startingSoonAt); counting from `now` instead
        // would over-count by exactly that band.
        gt(stream.scheduledStartAt, startingSoonAt),
        lte(stream.scheduledStartAt, new Date(now.getTime() + hours * 60 * 60 * 1000)),
        ...shared,
      ];
    }
    const rows = await db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...where));
    return Number(rows[0]?.total ?? 0);
  },
  ['count-feed-streams'],
  { revalidate: 30, tags: ['streams'] },
);

/**
 * Per-link freshness across all approved channels. Used by the home page to
 * show a "data may be stale" banner when any link is overdue by more than its
 * configured poll cadence plus the 10-minute grace. This prevents a recent
 * WebSub callback for one YouTube channel from hiding a wedged daemon.
 * Cached for 30s: with
 * StreamStatusRefresh triggering router.refresh() and N concurrent visitors,
 * that still prevents duplicate reads across concurrent requests.
 */
export const getPollFreshness = cachedQuery(
  async (): Promise<PollFreshness> => {
    if (skipBuildTimeQuery()) {
      return {
        oldestOverdue: null,
        ageMs: null,
        overdueCount: 0,
        totalCount: 0,
        neverPolledCount: 0,
      };
    }
    const db = getDb();
    const rows = await db
      .select({
        lastSuccessfulPollAt: channelPlatformLink.lastSuccessfulPollAt,
        pollIntervalSeconds: channelPlatformLink.pollIntervalSeconds,
      })
      .from(channelPlatformLink)
      .innerJoin(channel, eq(channel.id, channelPlatformLink.channelId))
      .where(visibleChannel);
    return summarizePollFreshness(rows);
  },
  ['poll-freshness'],
  { revalidate: 30, tags: ['poll-freshness'] },
);

/**
 * Watch-page primary stream lookup. Cached for 15s and keyed by
 * (platform, videoId) so concurrent viewers of the same stream share a
 * single round-trip. Volatile fields (status, viewer count) are kept fresh
 * by the client-side `<StreamLiveState>` polling the /snapshot endpoint
 * (which has its own ~10s CDN cache), so the 15s window here only stales
 * cards/sidebars — not the live state shown next to the player.
 */
/**
 * Watch-page lookup for an EXTERNAL (non-roster) stream — the temporary
 * 24h watch page sourced from the `external_stream` table.
 *
 * Returns null when:
 *   - No external_stream row matches (platform, videoId).
 *   - The row's `expires_at` has passed — caller renders 404.
 *   - The backing external_streamer was demoted to rejected/pending after
 *     spawn (we don't want chip strips that resurrect rejected talents).
 *
 * Not cached separately — temp pages are rare reads and the response is
 * small. The caller (watch page) is already `force-dynamic`.
 */
export async function getExternalStreamByPlatformId(
  platform: Platform,
  videoId: string,
): Promise<ExternalStreamWatchData | null> {
  const db = getDb();
  const rows = (await db.execute(sql`
    SELECT
      es.id                     AS "id",
      es.platform               AS "platform",
      es.platform_video_id      AS "platformVideoId",
      es.title                  AS "title",
      es.description            AS "description",
      es.thumbnail_url          AS "thumbnailUrl",
      es.status                 AS "status",
      es.scheduled_start_at     AS "scheduledStartAt",
      es.actual_start_at        AS "actualStartAt",
      es.actual_end_at          AS "actualEndAt",
      es.expires_at             AS "expiresAt",
      es.detected_via_stream_id AS "detectedViaStreamId",
      x.id                      AS "externalStreamerId",
      x.display_name            AS "externalDisplayName",
      x.raw_name                AS "externalRawName",
      x.avatar_url              AS "externalAvatarUrl",
      -- Slot-matched: this page plays Twitch live by channel login, so the
      -- handle must belong to the slot whose platform is THIS page's, never
      -- the identity's primary handle (a YouTube-primary talent's Twitch
      -- page would otherwise get their YouTube handle — dead player).
      ${externalSlotSql('x', sql`es.platform`, 'channel_url')} AS "externalChannelUrl",
      ${externalSlotSql('x', sql`es.platform`, 'handle')}      AS "externalPlatformHandle",
      ${externalSlotSql('x', sql`es.platform`, 'channel_id')}  AS "externalPlatformChannelId",
      x.review_status           AS "externalReviewStatus"
    FROM external_stream es
    JOIN external_streamer x ON x.id = es.external_streamer_id
    WHERE es.platform = ${platform}
      AND es.platform_video_id = ${videoId}
      AND es.expires_at > now()
      AND x.review_status = 'approved'
    LIMIT 1
  `)) as Array<{
    id: string;
    platform: Platform;
    platformVideoId: string;
    title: string | null;
    description: string | null;
    thumbnailUrl: string | null;
    status: StreamStatus;
    scheduledStartAt: Date | string | null;
    actualStartAt: Date | string | null;
    actualEndAt: Date | string | null;
    expiresAt: Date | string;
    detectedViaStreamId: string | null;
    externalStreamerId: string;
    externalDisplayName: string | null;
    externalRawName: string;
    externalAvatarUrl: string | null;
    externalChannelUrl: string | null;
    externalPlatformHandle: string | null;
    externalPlatformChannelId: string | null;
    externalReviewStatus: 'pending' | 'approved' | 'rejected';
  }>;
  const r = rows[0];
  if (!r) return null;
  return {
    kind: 'external',
    id: r.id,
    platform: r.platform,
    platformVideoId: r.platformVideoId,
    title: r.title ?? '',
    description: r.description,
    status: r.status,
    scheduledStartAt: r.scheduledStartAt ? new Date(r.scheduledStartAt) : null,
    actualStartAt: r.actualStartAt ? new Date(r.actualStartAt) : null,
    actualEndAt: r.actualEndAt ? new Date(r.actualEndAt) : null,
    thumbnailUrl: r.thumbnailUrl,
    expiresAt: new Date(r.expiresAt),
    detectedViaStreamId: r.detectedViaStreamId,
    external: {
      id: r.externalStreamerId,
      displayName: r.externalDisplayName || r.externalRawName,
      avatarUrl: r.externalAvatarUrl,
      channelUrl: r.externalChannelUrl,
      platformHandle: r.externalPlatformHandle,
      platformChannelId: r.externalPlatformChannelId,
    },
  };
}

export interface ExternalStreamWatchData {
  permanentLiveEnabled?: boolean;
  kind: 'external';
  id: string;
  platform: Platform;
  platformVideoId: string;
  title: string;
  description: string | null;
  status: StreamStatus;
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  thumbnailUrl: string | null;
  expiresAt: Date;
  /** The host VSPO stream whose classifier pass spawned this temp page. */
  detectedViaStreamId: string | null;
  external: {
    id: string;
    displayName: string;
    avatarUrl: string | null;
    channelUrl: string | null;
    platformHandle: string | null;
    platformChannelId: string | null;
  };
}

export const getStreamByPlatformId = cachedQuery(
  async (
    platform: Platform,
    videoId: string,
  ): Promise<
    | (StreamCardRow & {
        channelPlatformHandle: string | null;
        description: string | null;
      })
    | null
  > => {
    const db = getDb();
    // `description` is fetched only on this read path — feed queries don't
    // pull it because the average ~1.1KB body × 30 rows would balloon the
    // page-level cache for no UI benefit.
    const rows = await db
      .select({
        ...streamSelect,
        channelPlatformHandle: channelPlatformLink.platformHandle,
        description: stream.description,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .leftJoin(
        channelPlatformLink,
        and(eq(channelPlatformLink.channelId, channel.id), eq(channelPlatformLink.platform, stream.platform)),
      )
      .where(
        and(
          eq(stream.platform, platform),
          eq(stream.platformVideoId, videoId),
          // Moderation gate (visibleStream), matching every sibling listing
          // query in this module. Without it the direct `/watch/<platform>/<videoId>`
          // URL rendered streams from channels an admin had left pending,
          // rejected, or deactivated — de-listed everywhere else but still
          // reachable by anyone who knows the platform video id, which is
          // public. A moderation decision has to hold on the direct path too,
          // not only on the surfaces that happen to enumerate rows.
          visibleStream,
        ),
      )
      .limit(1);
    if (!rows[0]) return null;
    return {
      ...rowToCard(rows[0]),
      channelPlatformHandle: rows[0].channelPlatformHandle ?? null,
      description: rows[0].description ?? null,
    };
  },
  ['get-stream-by-platform-id'],
  { revalidate: 15, tags: ['streams'] },
);

interface ChannelDirectoryRow {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  accentColor: string | null;
  debutDate: string | null;
  /** Branch code (`JP`, `EN`, …). Null for channels outside a branch. */
  country: string | null;
  primaryPlatform: Platform;
  isLive: boolean;
  upcomingCount: number;
  lastStreamAt: Date | null;
}

const CHANNEL_DIRECTORY_ROLLUP_BUCKET_MS = 30_000;

/**
 * All approved + active channels with rolled-up presence (whether they're
 * live now, how many scheduled streams they have queued up, and when they
 * most recently streamed). Used by /channels.
 *
 * A grouped stream rollup keeps this to one scan of `stream` instead of
 * correlated live/upcoming/last-stream subqueries per channel. Cache shared
 * across requests for 30s and tagged with `streams` because the card badges
 * are stream-derived, not static channel metadata.
 */
export function listAllChannels(): Promise<ChannelDirectoryRow[]> {
  const bucket = Math.floor(Date.now() / CHANNEL_DIRECTORY_ROLLUP_BUCKET_MS);
  return listAllChannelsCached(bucket);
}

const listAllChannelsCached = cachedQuery(
  async (_bucket: number): Promise<ChannelDirectoryRow[]> => {
    void _bucket;
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const streamRollup = db
      .select({
        channelId: stream.channelId,
        isLive: sql<boolean>`bool_or(${stream.status} = 'live')`.as('is_live'),
        upcomingCount: sql<number>`count(*) filter (where ${stream.status} = 'scheduled')::int`.as('upcoming_count'),
        lastStreamAt: sql<Date | null>`max(coalesce(${stream.actualEndAt}, ${stream.actualStartAt}))`.as('last_stream_at'),
      })
      .from(stream)
      .where(and(eq(stream.isHidden, false), notTwitchSchedulePlaceholder))
      .groupBy(stream.channelId)
      .as('directory_stream_rollup');
    const rows = await db
      .select({
        id: channel.id,
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        accentColor: channel.accentColor,
        debutDate: channel.debutDate,
        country: channel.country,
        primaryPlatform: channel.primaryPlatform,
        isLive: sql<boolean>`coalesce(${streamRollup.isLive}, false)`,
        upcomingCount: sql<number>`coalesce(${streamRollup.upcomingCount}, 0)::int`,
        lastStreamAt: streamRollup.lastStreamAt,
      })
      .from(channel)
      .leftJoin(streamRollup, eq(streamRollup.channelId, channel.id))
      .where(visibleChannel)
      .orderBy(sql`${channel.debutDate} asc nulls last`, asc(channel.displayName));
    return rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      displayName: r.displayName,
      avatarUrl: r.avatarUrl,
      accentColor: r.accentColor,
      debutDate: r.debutDate,
      country: r.country,
      primaryPlatform: r.primaryPlatform,
      isLive: Boolean(r.isLive),
      upcomingCount: Number(r.upcomingCount ?? 0),
      lastStreamAt: r.lastStreamAt ? new Date(r.lastStreamAt) : null,
    }));
  },
  ['list-all-channels', 'stream-rollup-v4-branch'],
  { revalidate: 30, tags: ['list-all-channels', 'streams'] },
);

export async function getChannelBySlug(slug: string) {
  const db = getDb();
  const rows = await db
    .select()
    .from(channel)
    .where(and(eq(channel.slug, slug), visibleChannel))
    .limit(1);
  return rows[0] ?? null;
}

interface ChannelPlatformLinkRow {
  platform: Platform;
  platformChannelId: string;
  platformHandle: string | null;
}

/**
 * Per-channel platform links — used by the channel page to render YouTube /
 * Twitch icon-links to the member's external profile. A member may be on
 * both, so we always return the full set (typically 1–2 rows).
 */
export async function listChannelPlatformLinks(channelId: string): Promise<ChannelPlatformLinkRow[]> {
  const db = getDb();
  const rows = await db
    .select({
      platform: channelPlatformLink.platform,
      platformChannelId: channelPlatformLink.platformChannelId,
      platformHandle: channelPlatformLink.platformHandle,
    })
    .from(channelPlatformLink)
    .where(eq(channelPlatformLink.channelId, channelId));
  return rows;
}

/** Streams for a set of channels, bucketed by status. Used by `/favorites`. */
export async function listStreamsForChannels(
  channelIds: string[],
  opts: {
    upcomingHours?: number;
    recentHours?: number;
  } & Pick<ListOpts, 'branchFilter' | 'gameFilter' | 'platformFilter'> = {},
): Promise<{ live: StreamCardRow[]; upcoming: StreamCardRow[]; recent: StreamCardRow[] }> {
  if (skipBuildTimeQuery() || channelIds.length === 0) {
    return { live: [], upcoming: [], recent: [] };
  }
  // The follow dashboard's filter bar narrows all three buckets identically —
  // that is exactly why it only offers facets which mean the same thing in
  // each of them.
  const shared = {
    channelIdsFilter: channelIds,
    branchFilter: opts.branchFilter,
    gameFilter: opts.gameFilter,
    platformFilter: opts.platformFilter,
  };
  const [live, upcoming, recent] = await Promise.all([
    listLiveStreams({ limit: 60, ...shared }),
    listUpcomingStreams({ limit: 60, withinHours: opts.upcomingHours ?? 12, ...shared }),
    listRecentStreams({ limit: 60, withinHours: opts.recentHours ?? 24, ...shared }),
  ]);
  return { live, upcoming, recent };
}

/**
 * Per-channel stream list, bucketed by status. Used by the watch-page
 * sidebar (top 4 of each status) and the channel detail page (up to ~24).
 * Cached for 30s — the watch page calls this three times per render
 * (live / scheduled / ended) and on a popular stream that turns into
 * 3×concurrent-viewers DB hits per route navigation otherwise. Volatile
 * counts on the related cards lag at most 30s, which is fine for "other
 * streams from this channel" sidebars.
 */
export const listChannelStreams = cachedQuery(
  async (
    channelId: string,
    status: StreamStatus,
    limit = 50,
    offset = 0,
  ): Promise<StreamCardRow[]> => {
    const db = getDb();
    const filters = [
      eq(stream.channelId, channelId),
      eq(stream.status, status),
      visibleStream,
    ];
    // For ended rows, hide un-archived broadcasts — see listRecentStreams.
    if (status === 'ended') filters.push(eq(stream.hasArchive, true));
    const rows = await db
      .select(streamSelect)
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...filters))
      .orderBy(
        status === 'ended'
          ? desc(stream.actualEndAt)
          : status === 'live'
            ? asc(stream.actualStartAt)
            : asc(stream.scheduledStartAt),
      )
      .limit(limit)
      .offset(offset);
    return withSubtitleFlags(rows.map(rowToCard));
  },
  ['list-channel-streams'],
  { revalidate: 30, tags: ['streams'] },
);

// ─── Archive filters → SQL (shared by /streams and its facet cross-tab) ────

/**
 * Stream length in minutes. One expression, referenced by both the row
 * filter and the facet cross-tab, so a bucket boundary can never drift
 * between "what the chip counts" and "what the chip selects".
 */
const archiveDurationMinutes = sql`EXTRACT(EPOCH FROM (${stream.actualEndAt} - ${stream.actualStartAt})) / 60`;

/** One length bucket, as a self-contained parenthesised predicate. */
function archiveDurationArm(d: ArchiveDuration): SQL {
  const { minMinutes, maxMinutes } = ARCHIVE_DURATION_BOUNDS[d];
  return maxMinutes === null
    ? sql`(${archiveDurationMinutes} >= ${minMinutes})`
    : sql`(${archiveDurationMinutes} >= ${minMinutes} AND ${archiveDurationMinutes} < ${maxMinutes})`;
}

/**
 * Length filter. `actual_start_at` is nullable (a Twitch broadcast the poller
 * only ever saw as ended has no start), and a row with no length belongs in
 * no bucket — so a length filter excludes it rather than guessing zero.
 */
function buildArchiveDurationCondition(durations: ArchiveDuration[]): SQL | undefined {
  if (durations.length === 0) return undefined;
  return and(isNotNull(stream.actualStartAt), or(...durations.map(archiveDurationArm))!);
}

/**
 * One content marker, as an EXISTS against its side table. EXISTS rather than
 * a join so a stream with three clips still counts once and the row list
 * doesn't need a DISTINCT.
 */
function buildArchiveFlagCondition(flag: ArchiveFlag): SQL {
  switch (flag) {
    case 'sub':
      // subtitle_track stores `platform` as text (it predates the enum and is
      // written by the local subtitle runner, not the poller), so the enum
      // column casts to match rather than the other way round.
      return sql`EXISTS (SELECT 1 FROM ${subtitleTrack} st WHERE st.platform = ${stream.platform}::text AND st.platform_video_id = ${stream.platformVideoId})`;
    case 'collab':
      // Pending rows can't chip on a card, so they don't count as a collab
      // here either — same rule as the collab pill.
      return sql`EXISTS (SELECT 1 FROM ${streamCollaborator} sc WHERE sc.stream_id = ${stream.id} AND sc.review_status = 'approved')`;
    case 'clip':
      return sql`EXISTS (SELECT 1 FROM ${clipVideo} cv WHERE cv.source_stream_id = ${stream.id} AND cv.status = 'visible')`;
  }
}

/**
 * Exactly one of the three time shapes reaches SQL — `parseArchiveFilters`
 * has already resolved the precedence, so this picks the first one set.
 * All three compare `actual_end_at`, the column
 * `stream_ended_archive_visible_idx` is built on.
 */
function buildArchiveTimeCondition(f: ArchiveFilterState): SQL | undefined {
  if (f.from && f.to) {
    // `to` names a day the viewer wants included, so the upper bound is the
    // start of the following day — a half-open [from, to+1) window. Comparing
    // against midnight of `to` would make from=to match nothing at all.
    const start = new Date(`${f.from}T00:00:00.000Z`);
    const end = new Date(`${f.to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    return and(gte(stream.actualEndAt, start), lt(stream.actualEndAt, end));
  }
  if (f.year !== null) {
    return and(
      gte(stream.actualEndAt, new Date(Date.UTC(f.year, 0, 1))),
      lt(stream.actualEndAt, new Date(Date.UTC(f.year + 1, 0, 1))),
    );
  }
  if (f.range) {
    return gte(
      stream.actualEndAt,
      new Date(Date.now() - ARCHIVE_RANGE_DAYS[f.range] * 86_400_000),
    );
  }
  return undefined;
}

/**
 * The filter bar, as SQL. Facets AND together — each token the viewer adds
 * narrows the set, which is what the removable-token UI promises.
 */
export function buildArchiveFilterConditions(f: ArchiveFilterState): SQL[] {
  const out: SQL[] = [];
  const time = buildArchiveTimeCondition(f);
  if (time) out.push(time);
  // `game` reaches here only from surfaces whose spec offers it (/streams);
  // a spec that doesn't parses to `game: null`, and this arm is inert.
  if (f.game) out.push(buildCategoryCondition(f.game));
  if (f.platform) out.push(eq(stream.platform, f.platform));
  if (f.branch) out.push(eq(channel.country, f.branch));
  if (f.members.length > 0) out.push(inArray(channel.slug, f.members));
  const duration = buildArchiveDurationCondition(f.durations);
  if (duration) out.push(duration);
  for (const flag of f.flags) out.push(buildArchiveFlagCondition(flag));
  return out;
}

/** Sort order for the archive grid. See ARCHIVE_SORTS for why there's no
 *  "most viewers". */
function archiveOrderBy(sort: ArchiveSort): SQL[] {
  switch (sort) {
    case 'old':
      return [asc(stream.actualEndAt), asc(stream.id)];
    case 'long':
      // NULLS LAST so lengthless rows sink instead of leading the page, and a
      // date + unique ID tiebreak so equal-length streams ending together
      // cannot appear on two consecutive pages.
      return [
        sql`(${stream.actualEndAt} - ${stream.actualStartAt}) DESC NULLS LAST`,
        desc(stream.actualEndAt),
        desc(stream.id),
      ];
    default:
      return [desc(stream.actualEndAt), desc(stream.id)];
  }
}

/**
 * Every number the filter bar's dropdowns show, from one scan of whatever
 * rows `base` selects.
 *
 * These counts are deliberately NOT contextual — they describe the whole
 * collection, not the intersection with whatever else is currently selected.
 * That's a performance decision with a UX payoff. Contextual counts would
 * make every distinct combination of filters its own cache entry and its own
 * sequential scan, on a page that already can't be served from the CDN and
 * against a 60-connection pool that doesn't autoscale with the functions in
 * front of it. Static counts give one cache entry per collection, shared by
 * every viewer and every combination, and they answer the question the
 * viewer is actually asking at the moment they open a dropdown: how much of
 * this archive is on Twitch / is subtitled / is from 2024. The count for
 * what they've actually selected is `getArchiveTotal`.
 *
 * Grouping by (channel, platform, year) keeps the result under ~300 rows —
 * roster size × 2 platforms × the years the archive spans — and every other
 * facet rolls up from it in JS with FILTER aggregates riding along.
 *
 * `flags.clip` is deliberately left null. The other two markers are hashed
 * subplans the planner runs once (subtitle_track ~0.2ms, stream_collaborator
 * ~27ms over 14k rows), but every shape of the clip lookup is expensive on
 * this data: as a correlated EXISTS the planner picks a per-row index probe
 * and charges ~0.28ms × 2,041 rows ≈ 570ms, and as an uncorrelated semi-join
 * or a DISTINCT LEFT JOIN it scans all of `clip_video_source_stream_idx`,
 * where a chronically stale visibility map turns the index-only scan into
 * ~26k heap fetches and 2.3s. clip_video is written continuously by the clip
 * poller, so autovacuum never gets far enough ahead for that to settle —
 * measured 2026-08-21, hours after an autovacuum, with 5,600 dead tuples
 * still on the table. Measured against the 雑談 archive (2,041 of 30,817
 * ended rows).
 *
 * So the count is dropped and the FILTER still ships: `<ArchiveFilterBar>`
 * renders that one option without a number. A missing count on one marker is
 * a far smaller cost than making all six facet dropdowns wait on clip_video.
 * If clip_video's visibility map ever stops going stale, adding the column
 * back is a one-line change.
 *
 * `base` is the collection's identity (`archiveBase()` on `/streams`). It is
 * a parameter rather than a constant so a narrower collection can reuse the
 * same cross-tab: what counts as the collection may differ, how it is
 * measured must not, or two surfaces disagree about the same stream.
 */
export async function archiveFacetCounts(base: SQL[]): Promise<CategoryFacetCounts> {
    const db = getDb();
    const rows = await db
      .select({
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        country: channel.country,
        platform: stream.platform,
        year: sql<number>`EXTRACT(YEAR FROM ${stream.actualEndAt})::int`,
        n: sql<number>`COUNT(*)::int`,
        r3d: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualEndAt} >= now() - interval '3 days')::int`,
        r7d: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualEndAt} >= now() - interval '7 days')::int`,
        r1m: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualEndAt} >= now() - interval '30 days')::int`,
        r3m: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualEndAt} >= now() - interval '90 days')::int`,
        r6m: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualEndAt} >= now() - interval '180 days')::int`,
        r1y: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualEndAt} >= now() - interval '365 days')::int`,
        dShort: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualStartAt} IS NOT NULL AND ${archiveDurationArm('short')})::int`,
        dMid: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualStartAt} IS NOT NULL AND ${archiveDurationArm('mid')})::int`,
        dLong: sql<number>`COUNT(*) FILTER (WHERE ${stream.actualStartAt} IS NOT NULL AND ${archiveDurationArm('long')})::int`,
        fSub: sql<number>`COUNT(*) FILTER (WHERE ${buildArchiveFlagCondition('sub')})::int`,
        fCollab: sql<number>`COUNT(*) FILTER (WHERE ${buildArchiveFlagCondition('collab')})::int`,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...base))
      // channel.id is the PK, so Postgres lets the other channel columns ride
      // along in the projection without joining the GROUP BY.
      .groupBy(channel.id, stream.platform, sql`EXTRACT(YEAR FROM ${stream.actualEndAt})`);

    const out: CategoryFacetCounts = {
      ...EMPTY_FACET_COUNTS,
      ranges: { ...EMPTY_FACET_COUNTS.ranges },
      platforms: { ...EMPTY_FACET_COUNTS.platforms },
      branches: { ...EMPTY_FACET_COUNTS.branches },
      durations: { ...EMPTY_FACET_COUNTS.durations },
      flags: { ...EMPTY_FACET_COUNTS.flags },
      years: [],
      members: [],
    };
    const byYear = new Map<number, number>();
    const byMember = new Map<string, CategoryFacetMember>();

    for (const r of rows) {
      const n = Number(r.n);
      out.total += n;
      out.ranges['3d'] += Number(r.r3d);
      out.ranges['7d'] += Number(r.r7d);
      out.ranges['1m'] += Number(r.r1m);
      out.ranges['3m'] += Number(r.r3m);
      out.ranges['6m'] += Number(r.r6m);
      out.ranges['1y'] += Number(r.r1y);
      out.durations.short += Number(r.dShort);
      out.durations.mid += Number(r.dMid);
      out.durations.long += Number(r.dLong);
      out.flags.sub = (out.flags.sub ?? 0) + Number(r.fSub);
      out.flags.collab = (out.flags.collab ?? 0) + Number(r.fCollab);
      if (r.platform === 'youtube' || r.platform === 'twitch') out.platforms[r.platform] += n;
      if (r.country === 'JP' || r.country === 'EN') out.branches[r.country] += n;
      const year = Number(r.year);
      byYear.set(year, (byYear.get(year) ?? 0) + n);
      const member = byMember.get(r.slug);
      if (member) member.count += n;
      else {
        byMember.set(r.slug, {
          slug: r.slug,
          displayName: r.displayName,
          avatarUrl: r.avatarUrl,
          country: r.country,
          count: n,
        });
      }
    }

    out.years = [...byYear.entries()]
      .map(([year, count]) => ({ year, count }))
      .sort((a, b) => b.year - a.year);
    out.members = [...byMember.values()].sort(
      (a, b) => b.count - a.count || a.slug.localeCompare(b.slug),
    );
    return out;
}

// ─── Unified streams browse (/streams) ───────────────────────────────────────

/**
 * The whole visible archive — every row `/streams` (past tab) can reach
 * before the filter bar narrows anything. No identity predicate: on
 * `/streams` the category and the member are facets (`?game=`, `?member=`)
 * that `buildArchiveFilterConditions` applies, not part of what the page IS
 * — the retired `/category?game=` and `/channel/[slug]/archive` pages each
 * baked one of them in here instead.
 *
 * Shared by the row list, the filtered total, the facet cross-tab, the
 * empty-state drop counts and the game-option list, so none of them can
 * disagree about what "the archive" means.
 */
function archiveBase(): SQL[] {
  return [
    eq(stream.status, 'ended' as const),
    visibleArchiveStream,
    // Drop ended-but-no-end-time orphans — they can't sort sensibly and they'd
    // inflate the total past the sum of the year buckets.
    isNotNull(stream.actualEndAt),
  ];
}

/**
 * The past tab of `/streams`: the whole ended-stream archive under the shared
 * filter bar. The category is one more facet here, not the page identity it
 * was on the retired `/category?game=` page.
 *
 * Deliberately NOT windowed to 24/72h like `listRecentStreams`, and offset
 * paging over an unbounded archive on purpose — this page exists so a viewer
 * can reach an old stream, and the bar's `time` facet is how they bound it
 * themselves.
 */
export const listArchiveStreams = cachedQuery(
  async (
    opts: { limit: number; offset: number; filters: ArchiveFilterState },
  ): Promise<StreamCardRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const rows = await db
      .select(streamSelect)
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...archiveBase(), ...buildArchiveFilterConditions(opts.filters)))
      .orderBy(...archiveOrderBy(opts.filters.sort))
      .limit(opts.limit)
      .offset(opts.offset);
    return withSubtitleFlags(rows.map(rowToCard));
  },
  ['list-archive-streams'],
  { revalidate: 60, tags: ['streams'] },
);

/**
 * How many archive rows the current selection matches — the result line, the
 * pager and the "Past" tab count.
 *
 * A real COUNT rather than the limit+1 probe the feeds use: a `?game=`
 * predicate is an OR across four columns that the planner resolves with a
 * sequential scan either way, so once we're paying for the scan the exact
 * total is nearly free — and it's what tells a viewer whether their filter
 * left 20 rows or 2,000. Unfiltered it is still one pass over the whole
 * archive plus the `channel` join — bounded by the archive size and cached,
 * but not an index-only count, so do not add callers casually.
 *
 * Callers key it on the narrowing only: `page` and `sort` are normalised
 * out of the state before it becomes the cache key, so the numbered pages
 * of one selection share a single COUNT entry.
 */
export const getArchiveTotal = cachedQuery(
  async (filters: ArchiveFilterState): Promise<number> => {
    if (skipBuildTimeQuery()) return 0;
    const db = getDb();
    const rows = await db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...archiveBase(), ...buildArchiveFilterConditions(filters)));
    return Number(rows[0]?.total ?? 0);
  },
  ['get-archive-total'],
  { revalidate: 60, tags: ['streams'] },
);

/**
 * Every number `/streams`' filter bar shows, from one scan of the whole
 * visible archive. Not contextual — `archiveFacetCounts` says why — and here
 * that matters more than anywhere: this is the single largest collection on
 * the site (every ended row, ~30k), and there is exactly one cache entry for
 * it, shared by every viewer of every tab and every filter combination. Its
 * `members` list doubles as the member facet's option roster with per-member
 * archive counts.
 */
export const getArchiveFacetCounts = cachedQuery(
  async (): Promise<CategoryFacetCounts> => {
    if (skipBuildTimeQuery()) return EMPTY_FACET_COUNTS;
    return archiveFacetCounts(archiveBase());
  },
  ['get-archive-facet-counts'],
  // No `streams` tag on purpose. The worker revalidates that tag every ~30s
  // (see lib/cached-query.ts), which would throw this scan away twenty times
  // per revalidate window and make the 300s meaningless. These are aggregate
  // counts over a multi-thousand-row archive — "how much of the archive is
  // on Twitch" does not change meaningfully in five minutes, and the number
  // for what the viewer actually selected comes from `getArchiveTotal`,
  // which is tagged and stays fresh.
  { revalidate: 300 },
);

/**
 * For each candidate filter state, how many archive rows it would match — in
 * ONE scan.
 *
 * Powers the empty-result recovery: when a combination lands on zero, the
 * page offers "drop <condition> → N results" for each applied condition
 * instead of a dead end. The naive shape is one COUNT per condition, i.e. one
 * sequential scan per condition on the page where the viewer is already
 * annoyed. Instead every candidate becomes a `COUNT(*) FILTER (WHERE …)`
 * column over the same scan of the archive, so N suggestions cost what one
 * count costs.
 *
 * Called only when the real total is 0, so the common path never pays for it.
 * Returns counts positionally, aligned with `states`.
 */
export const getArchiveDropCounts = cachedQuery(
  async (states: ArchiveFilterState[]): Promise<number[]> => {
    if (skipBuildTimeQuery()) return states.map(() => 0);
    if (states.length === 0) return [];
    const db = getDb();
    const columns: Record<string, SQL<number>> = {};
    states.forEach((st, i) => {
      const conds = buildArchiveFilterConditions(st);
      // A candidate with nothing left to filter on matches the whole archive,
      // and `and()` of an empty list is undefined rather than TRUE.
      const predicate = conds.length > 0 ? and(...conds)! : sql`TRUE`;
      columns[`c${i}`] = sql<number>`COUNT(*) FILTER (WHERE ${predicate})::int`;
    });
    const rows = await db
      .select(columns)
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(and(...archiveBase()));
    const r = rows[0];
    return states.map((_, i) => Number(r?.[`c${i}`] ?? 0));
  },
  ['get-archive-drop-counts'],
  { revalidate: 60, tags: ['streams'] },
);

interface ArchiveGameOptionRow {
  key: string;
  label: string;
  count: number | string;
}

/**
 * The game facet's options: the most-played games in the visible archive,
 * largest first.
 *
 * Grouped by `lower(trim(game_canonical))` with `mode()` picking the most
 * common spelling for the label — the same fold the `/category` directory
 * uses, so the option a viewer picks here names the same tile they would
 * have opened there, and `buildCategoryCondition`'s
 * `lower(game_canonical) = lower(value)` arm matches it exactly. Stream-type
 * categories (雑談, 歌枠 …) are NOT in this list on purpose: they come from
 * `stream_type`, not `game_canonical`, and the page prepends them from
 * `TYPE_CATEGORIES` so their labels can be localised.
 *
 * Bounded by `limit`: the long tail of one-off games is reachable through
 * `?game=` (the page appends the active value when it is not in the list),
 * it just does not get a dropdown row. Cached 300s without the `streams`
 * tag for the same reason as `getArchiveFacetCounts` — which game is in the
 * top 60 of a 30k-row archive does not move in five minutes.
 */
export const listArchiveGameOptions = cachedQuery(
  async (limit = 60): Promise<ArchiveGameOption[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const gameKey = sql`lower(trim(${streamClassification.gameCanonical}))`;
    const rows = (await db.execute(sql`
      SELECT ${gameKey}                                                                 AS key,
             mode() WITHIN GROUP (ORDER BY trim(${streamClassification.gameCanonical})) AS label,
             count(*)::int                                                              AS count
        FROM ${stream}
        JOIN ${channel} ON ${channel.id} = ${stream.channelId}
        JOIN ${streamClassification} ON ${streamClassification.streamId} = ${stream.id}
       WHERE ${and(
         ...archiveBase(),
         isNotNull(streamClassification.gameCanonical),
         sql`trim(${streamClassification.gameCanonical}) <> ''`,
       )}
       GROUP BY 1
       ORDER BY count DESC, key ASC
       LIMIT ${limit}
    `)) as unknown as ArchiveGameOptionRow[];
    return rows.map((r) => ({ value: r.label, label: r.label, count: Number(r.count) }));
  },
  ['list-archive-game-options'],
  { revalidate: 300 },
);

/**
 * Top N live + scheduled streams across all approved channels, ordered by
 * `actualStartAt DESC NULLS LAST, scheduledStartAt DESC`. Drives the
 * site-wide RSS feed at `/feed.xml` — RSS readers expect a single linear
 * stream of recent items, with live broadcasts (which already have a real
 * `actual_start_at`) ahead of still-scheduled ones.
 *
 * Cached for 5 min to match the RSS route's `Cache-Control: max-age=300` —
 * polling readers (Feedly, Inoreader, NetNewsWire) typically refresh every
 * 15–60 min, so a 5 min cache window collapses concurrent polls onto one
 * DB hit without staling content noticeably between pulls.
 */
export const listSyndicationStreams = cachedQuery(
  async (limit: number): Promise<StreamCardRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const rows = await db
      .select(streamSelect)
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(streamClassification, eq(streamClassification.streamId, stream.id))
      .where(
        and(
          visibleStream,
          or(eq(stream.status, 'live'), eq(stream.status, 'scheduled')),
        ),
      )
      .orderBy(
        sql`${stream.actualStartAt} desc nulls last`,
        desc(stream.scheduledStartAt),
      )
      .limit(limit);
    return withSubtitleFlags(rows.map(rowToCard));
  },
  // -v2 to abandon the poisoned cache entry from the initial deploy, where
  // the static prerender at build time filled the cache with an empty array
  // and the runtime requests kept hitting that stale value.
  ['list-syndication-streams-v2'],
  { revalidate: 300, tags: ['streams'] },
);

/**
 * A channel's next N upcoming streams (status = 'scheduled' with a real
 * `scheduled_start_at`), ordered by start time ascending. Powers the
 * per-channel iCal feed at `/channel/[slug]/schedule.ics`.
 *
 * Returns a slim projection — calendar clients need `(videoId, platform,
 * title, scheduledStartAt)` and not the channel/thumbnail/viewers payload
 * the card shape carries. Cached for 1 h to match the route's
 * `Cache-Control: max-age=3600`; iCal subscribers typically poll every
 * 1–6 hours.
 */
interface ChannelCalendarStreamRow {
  platform: Platform;
  platformVideoId: string;
  title: string;
  scheduledStartAt: Date;
}

export const listChannelUpcomingStreamsForCalendar = cachedQuery(
  async (channelId: string, limit: number): Promise<ChannelCalendarStreamRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const rows = await db
      .select({
        platform: stream.platform,
        platformVideoId: stream.platformVideoId,
        title: stream.title,
        scheduledStartAt: stream.scheduledStartAt,
      })
      .from(stream)
      .where(
        and(
          eq(stream.channelId, channelId),
          eq(stream.status, 'scheduled'),
          eq(stream.isHidden, false),
          notTwitchSchedulePlaceholder,
          isNotNull(stream.scheduledStartAt),
        ),
      )
      .orderBy(asc(stream.scheduledStartAt))
      .limit(limit);
    return rows
      .filter((r): r is { platform: Platform; platformVideoId: string; title: string; scheduledStartAt: Date } =>
        r.scheduledStartAt != null,
      )
      .map((r) => ({
        platform: r.platform,
        platformVideoId: r.platformVideoId,
        title: r.title,
        scheduledStartAt: r.scheduledStartAt,
      }));
  },
  ['list-channel-upcoming-streams-for-calendar'],
  { revalidate: 3600, tags: ['streams'] },
);

interface SitemapStreamRow {
  platform: Platform;
  platformVideoId: string;
  status: StreamStatus;
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
}

/**
 * Slim projection used by sitemap.ts to emit `/watch/*` entries. Only
 * indexable content (live + ended-and-archived) is returned; scheduled and
 * un-archived broadcasts would 404 or render dead-link cards. Ordered by
 * most-recent activity so the cap takes the freshest URLs.
 */
export const listRecentlyUpdatedStreams = cachedQuery(
  async (limit: number): Promise<SitemapStreamRow[]> => {
    if (skipBuildTimeQuery()) return [];
    const db = getDb();
    const rows = await db
      .select({
        platform: stream.platform,
        platformVideoId: stream.platformVideoId,
        status: stream.status,
        scheduledStartAt: stream.scheduledStartAt,
        actualStartAt: stream.actualStartAt,
        actualEndAt: stream.actualEndAt,
      })
      .from(stream)
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          visibleStream,
          or(
            eq(stream.status, 'live'),
            and(eq(stream.status, 'ended'), eq(stream.hasArchive, true)),
          ),
        ),
      )
      .orderBy(
        desc(sql`COALESCE(${stream.actualEndAt}, ${stream.actualStartAt}, ${stream.scheduledStartAt})`),
      )
      .limit(limit);
    return rows;
  },
  ['list-recently-updated-streams'],
  { revalidate: 300, tags: ['streams'] },
);

// ─── Shared filter helpers ───────────────────────────────────────────────────

/**
 * Build the optional `channelIdsFilter` / `branchFilter` / `gameFilter`
 * fragments shared across the live/upcoming/recent list queries. Each entry
 * returned is fed to `and(...)` — Drizzle treats `undefined` as a no-op so we
 * never need to special-case "no filter applied".
 */
function buildSharedFilters(opts: ListOpts) {
  const filters = [];
  if (opts.channelIdsFilter && opts.channelIdsFilter.length > 0) {
    filters.push(inArray(stream.channelId, opts.channelIdsFilter));
  } else if (opts.channelIdsFilter && opts.channelIdsFilter.length === 0) {
    // Empty array means "match nothing" — typical for a logged-in user with
    // zero favorites. Return a sentinel that filters the result set to zero
    // rows without erroring.
    filters.push(sql`false`);
  }
  if (opts.branchFilter) {
    filters.push(eq(channel.country, opts.branchFilter));
  }
  if (opts.gameFilter) {
    filters.push(buildCategoryCondition(opts.gameFilter));
  }
  if (opts.platformFilter) {
    filters.push(eq(stream.platform, opts.platformFilter));
  }
  if (opts.memberSlugsFilter && opts.memberSlugsFilter.length > 0) {
    // Unlike `channelIdsFilter`, an empty list here means "no member filter"
    // — it comes from the `?member=` facet, where no selection is every
    // member, not none. Slugs rather than ids so the URL can carry them.
    filters.push(inArray(channel.slug, opts.memberSlugsFilter));
  }
  return filters;
}

/**
 * The `?game=<value>` predicate, shared by every feed list and the `/streams`
 * archive. Requires `streamClassification` to be LEFT JOINed by the caller.
 *
 * OR-matches across every source a category value might live in:
 *   • LLM's resolved_topic_slug (curated slug taxonomy, populated by the
 *     classifier)
 *   • LLM's gameCanonical (free-form English game name — "Stardew Valley"),
 *     matched against both the raw value and, for a curated slug, that slug's
 *     display label: the classifier writes "Apex Legends", not "apex"
 *   • curated topic_slug (the indexed ingest-time regex slug) — ONLY while
 *     the LLM hasn't classified the row. Same rule `deriveCardGame` applies
 *     to the chip, and for the same reason: the ingest regex is deliberately
 *     permissive, so a sensitivity footer reading "APEX ➫ DPI 800" pins
 *     `topic_slug = 'apex'` on a Rust stream forever. Trusting it after
 *     classification put 2,242 non-Apex streams (GTA V, Genshin, League,
 *     Overwatch 2 …) on /streams?game=apex while their own cards read
 *     "Rust" — the filter contradicting the chip it was reached from.
 *     `freechat` is exempt: those rooms are identified by title at ingest
 *     (see `isFreeChatTitle`), which is exactly the priority-0 signal
 *     `deriveCardGame` trusts over any classification.
 *   • LLM's stream_type, via the alias table in ./categories — this is the
 *     arm that makes the 雑談 / 同時視聴 / コラボ chips resolve to anything
 *     at all; before it existed they matched none of the four other arms and
 *     every click landed on an empty feed
 *   • title hashtag (e.g. "#ぶいすぽ激ロー") for event/series-tagged streams
 *     that aren't in the curated taxonomy
 *
 * `<GameChip>` uses the curated slug when one exists and falls back to the
 * label, so one filter value covers all of these without the chip needing to
 * know which kind it holds.
 */
function buildCategoryCondition(value: string): SQL {
  const g = value;
  const streamTypes = resolveCategoryStreamTypes(g);
  const curatedLabel = getGameFilterLabel(g);
  const arms: Array<SQL | undefined> = [
    eq(streamClassification.resolvedTopicSlug, g),
    sql`lower(trim(${streamClassification.gameCanonical})) = lower(${g})`,
    g === 'freechat'
      ? eq(stream.topicSlug, g)
      : and(eq(stream.topicSlug, g), isNull(streamClassification.classifiedAt)),
  ];
  if (curatedLabel) {
    arms.push(sql`lower(trim(${streamClassification.gameCanonical})) = lower(${curatedLabel})`);
  }
  if (streamTypes.length > 0) {
    // Free-chat rooms classify as `chat` but are their own category — the
    // same priority-0 rule `deriveCardGame` applies when it labels them
    // フリーチャット rather than 雑談. Without this exclusion a 雑談 filter
    // leads with a dozen placeholder rooms scheduled years out that never
    // broadcast, because those are exactly the `chat` rows with a future
    // scheduled_start_at.
    arms.push(
      and(
        inArray(streamClassification.streamType, streamTypes),
        notFreeChatTopicSql,
      ),
    );
  }
  // Hashtag arm only for genuine game/event values. A stream type is never
  // written as a hashtag, and short ASCII type values ('chat', 'collab')
  // would drag in every unrelated title that happens to carry `#chat`.
  if (!isTypeCategory(g)) {
    // ILIKE wildcard escape — % / _ / \ are pattern characters in LIKE.
    const esc = g.replace(/[\\%_]/g, (c) => `\\${c}`);
    arms.push(sql`${stream.title} ILIKE ${'%#' + esc + '%'}`);
    arms.push(sql`${stream.title} ILIKE ${'%＃' + esc + '%'}`);
  }
  return or(...arms)!;
}
