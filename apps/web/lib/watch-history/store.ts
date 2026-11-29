import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1WatchHistoryStore} from './d1-store';
import {
  getDb,
  streamWatchProgress,
  stream,
  channel,
  eq,
  and,
  desc,
  gte,
  inArray,
  lt,
  sql,
} from '@tsukimi/db';
import type { DB, Platform } from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';
import {
  ARCHIVE_RANGE_DAYS,
  type ArchiveFilterState,
} from '@/lib/streams/archive-filters';

export interface WatchHistoryRecord {userId:string;streamId:string;position:number|null;duration:number|null}
export interface WatchHistoryOptions {limit:number;offset:number;filters?:ArchiveFilterState}
export interface WatchHistoryRow {
  id:string;positionSeconds:number|null;maxPositionSeconds:number|null;durationSeconds:number|null;
  firstWatchedAt:Date;lastWatchedAt:Date;streamId:string;streamTitle:string;streamThumbnailUrl:string|null;
  streamPlatform:Platform;streamPlatformVideoId:string;streamStatus:'scheduled'|'live'|'ended';
  channelId:string;channelSlug:string;channelDisplayName:string;channelAvatarUrl:string|null;channelAccentColor:string|null;
}
export interface HistoryChannel {slug:string;displayName:string;avatarUrl:string|null;country:string|null;count:number}
export interface WatchHistoryStore {
  record(input:WatchHistoryRecord):Promise<void>;
  get(userId:string,streamId:string):Promise<{positionSeconds:number|null;durationSeconds:number|null}[]>;
  count(userId:string,filters:ArchiveFilterState):Promise<number>;
  channels(userId:string):Promise<HistoryChannel[]>;
  list(userId:string,opts:WatchHistoryOptions):Promise<WatchHistoryRow[]>;
  delete(userId:string,id:string):Promise<void>;
  clear(userId:string):Promise<void>;
}
/** Default remains PostgreSQL until full website validation and cutover. */
export function getWatchHistoryStore():WatchHistoryStore {return getNativeWebStore(createD1WatchHistoryStore)??createPostgresWatchHistoryStore();}

const MIN_RESUME_SECONDS=30,RESTART_TAKEOVER_SECONDS=300;
function historyFilters(f: ArchiveFilterState): SQL[] {
  const out: SQL[] = [];
  const watched = streamWatchProgress.lastWatchedAt;
  if (f.from && f.to) {
    const start = new Date(`${f.from}T00:00:00.000Z`);
    const end = new Date(`${f.to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    out.push(gte(watched, start), lt(watched, end));
  } else if (f.year !== null) {
    out.push(
      gte(watched, new Date(Date.UTC(f.year, 0, 1))),
      lt(watched, new Date(Date.UTC(f.year + 1, 0, 1))),
    );
  } else if (f.range) {
    out.push(gte(watched, new Date(Date.now() - ARCHIVE_RANGE_DAYS[f.range] * 86_400_000)));
  }
  if (f.platform) out.push(eq(stream.platform, f.platform));
  if (f.members.length > 0) out.push(inArray(channel.slug, f.members));
  return out;
}

/** Sort order. `new`/`old` are about when you watched, not when it aired —
 *  the same reasoning as the time filter above. */
function historyOrderBy(sort: ArchiveFilterState['sort']): SQL[] {
  switch (sort) {
    case 'old':
      return [sql`${streamWatchProgress.lastWatchedAt} ASC`];
    case 'long':
      return [
        sql`${streamWatchProgress.durationSeconds} DESC NULLS LAST`,
        sql`${streamWatchProgress.lastWatchedAt} DESC`,
      ];
    default:
      return [sql`${streamWatchProgress.lastWatchedAt} DESC`];
  }
}

/** Original storage expressions; best-effort policy belongs to queries.ts. */
export function createPostgresWatchHistoryStore(db:DB=getDb()):WatchHistoryStore {
  return {
    async record({userId,streamId,position,duration}) {
      await db.execute(sql`
      INSERT INTO stream_watch_progress
        (user_id, stream_id, position_seconds, max_position_seconds, duration_seconds)
      VALUES (
        ${userId}::uuid,
        ${streamId}::uuid,
        ${position}::integer,
        ${position}::integer,
        ${duration}::integer
      )
      ON CONFLICT (user_id, stream_id) DO UPDATE SET
        -- Guard the resume point against being erased by a fresh open.
        --
        -- Opening an archive from the feed mounts the player at 0:00, and the
        -- heartbeat faithfully reports the opening minutes — which used to
        -- overwrite a real resume point, so a stream the viewer had watched
        -- 55 minutes into came back offering nothing. A beat inside the
        -- restart window means "just opened this", not "abandoned the old
        -- spot", so it may not pull a stored point that sits meaningfully
        -- deeper. Once the restart passes the window it takes over — that is
        -- a deliberate rewatch — and last_watched_at advances either way.
        position_seconds     = CASE
          WHEN EXCLUDED.position_seconds IS NULL
            THEN stream_watch_progress.position_seconds
          WHEN EXCLUDED.position_seconds < ${RESTART_TAKEOVER_SECONDS}
               AND COALESCE(stream_watch_progress.position_seconds, 0)
                   >= EXCLUDED.position_seconds + ${MIN_RESUME_SECONDS}
            THEN stream_watch_progress.position_seconds
          ELSE EXCLUDED.position_seconds
        END,
        -- GREATEST only when the incoming beat actually carries a position.
        -- COALESCE(...,0) on both sides used to fabricate a 0 high-water mark
        -- for live rows, which have no position by design; production rows
        -- came back with max_position_seconds = 0 instead of NULL.
        max_position_seconds = CASE
          WHEN EXCLUDED.max_position_seconds IS NULL
            THEN stream_watch_progress.max_position_seconds
          ELSE GREATEST(
            COALESCE(stream_watch_progress.max_position_seconds, EXCLUDED.max_position_seconds),
            EXCLUDED.max_position_seconds
          )
        END,
        -- Keep the last non-null duration: a heartbeat fired before the
        -- player finished its handshake reports null, and overwriting a
        -- known duration with that would blank the progress bar.
        duration_seconds     = COALESCE(EXCLUDED.duration_seconds, stream_watch_progress.duration_seconds),
        last_watched_at      = now()
    `);
    },
    async get(userId,streamId) {
      return db
      .select({
        positionSeconds: streamWatchProgress.positionSeconds,
        durationSeconds: streamWatchProgress.durationSeconds,
      })
      .from(streamWatchProgress)
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(streamWatchProgress.streamId, streamId),
        ),
      )
      .limit(1);
    },
    async count(userId,filters) {
      const rows = await db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(stream.isHidden, false),
          ...historyFilters(filters),
        ),
      );
    return Number(rows[0]?.total ?? 0);
    },
    async channels(userId) {
      const rows = await db
      .select({
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        country: channel.country,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(and(eq(streamWatchProgress.userId, userId), eq(stream.isHidden, false)))
      .groupBy(channel.id)
      .orderBy(sql`COUNT(*) DESC`);
    return rows.map((r) => ({
      slug: r.slug,
      displayName: r.displayName,
      avatarUrl: r.avatarUrl,
      country: r.country,
      count: Number(r.count),
    }));
    },
    async list(userId,opts) {
      const cap=opts.limit,filters=opts.filters;
      return db
      .select({
        id: streamWatchProgress.id,
        positionSeconds: streamWatchProgress.positionSeconds,
        maxPositionSeconds: streamWatchProgress.maxPositionSeconds,
        durationSeconds: streamWatchProgress.durationSeconds,
        firstWatchedAt: streamWatchProgress.firstWatchedAt,
        lastWatchedAt: streamWatchProgress.lastWatchedAt,
        streamId: stream.id,
        streamTitle: stream.title,
        streamThumbnailUrl: stream.thumbnailUrl,
        streamPlatform: stream.platform,
        streamPlatformVideoId: stream.platformVideoId,
        streamStatus: stream.status,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
      })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(stream.isHidden, false),
          ...(filters ? historyFilters(filters) : []),
        ),
      )
      .orderBy(...(filters ? historyOrderBy(filters.sort) : [desc(streamWatchProgress.lastWatchedAt)]))
      .limit(cap)
      .offset(opts.offset ?? 0);
    },
    async delete(userId,id) {
      await db.delete(streamWatchProgress).where(and(eq(streamWatchProgress.userId,userId),eq(streamWatchProgress.id,id)));
    },
    async clear(userId) {
      await db.delete(streamWatchProgress).where(eq(streamWatchProgress.userId,userId));
    },
  };
}
