import type {AnyD1Database} from 'drizzle-orm/d1';
import type {SQL} from 'drizzle-orm';
import {createD1Db,streamWatchProgress,stream,channel,eq,and,desc,gte,lt,sql,encodeJsonb,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import {ARCHIVE_RANGE_DAYS,type ArchiveFilterState} from '@/lib/streams/archive-filters';
import type {WatchHistoryStore,WatchHistoryOptions} from './store';
const utf8=new TextEncoder();
function identity(value:string) {if(typeof value!=='string'||!/^([0-9a-f]{8}-)([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))throw Error('Invalid history identity');return value.toLowerCase();}
function bounded(value:unknown) {if(utf8.encode(encodeJsonb(value)).byteLength>16384)throw Error('History input exceeds16KiB');}
function validateFilters(f:ArchiveFilterState) {
  if(!f||typeof f!=='object'||!Array.isArray(f.members)||f.members.some(v=>typeof v!=='string'))throw Error('Invalid history filters');
  bounded(f);
}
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
  if (f.members.length > 0) out.push(sql`${channel.slug} IN (SELECT value FROM json_each(${JSON.stringify(f.members)}))`);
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

/** Explicit native binding; one statement per call and no retry/source fallback. */
export function createD1WatchHistoryStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):WatchHistoryStore {
  createD1Db(binding as AnyD1Database); // validate the inert binding
  async function batch(statements:Parameters<typeof binding.batch>[0],maxRows:number) {
    const rows=await binding.batch(statements);
    if(!Array.isArray(rows)||rows.length!==1||utf8.encode(JSON.stringify(rows)).byteLength>1048576||
      rows.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows||
        !Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0))throw Error('Invalid or over-bound history receipt');
    return rows;
  }
  // Each query gets its own immutable receipt bound, safe under concurrent calls.
  const client=(maxRows:number)=>createD1Db({prepare:binding.prepare.bind(binding),batch:statements=>batch(statements,maxRows)} as AnyD1Database);
  const run=<T>(operation:()=>Promise<T>)=>withD1YouTubeCommit(5000,operation,currentQueryAbortSignal());
  return {
    async record(input) {
      const userId=identity(input.userId),streamId=identity(input.streamId);
      const {position,duration}=input;
      if([position,duration].some(v=>v!==null&&(!Number.isSafeInteger(v)||v<0||v>86400)))throw Error('Invalid history seconds');
      await run(()=>batch([binding.prepare(`INSERT INTO public__stream_watch_progress
        (user_id,stream_id,position_seconds,max_position_seconds,duration_seconds)
        VALUES(?,?,?,?,?) ON CONFLICT(user_id,stream_id) DO UPDATE SET
        position_seconds=CASE WHEN excluded.position_seconds IS NULL THEN public__stream_watch_progress.position_seconds
          WHEN excluded.position_seconds<300 AND COALESCE(public__stream_watch_progress.position_seconds,0)>=excluded.position_seconds+30
            THEN public__stream_watch_progress.position_seconds ELSE excluded.position_seconds END,
        max_position_seconds=CASE WHEN excluded.max_position_seconds IS NULL THEN public__stream_watch_progress.max_position_seconds
          ELSE MAX(COALESCE(public__stream_watch_progress.max_position_seconds,excluded.max_position_seconds),excluded.max_position_seconds) END,
        duration_seconds=COALESCE(excluded.duration_seconds,public__stream_watch_progress.duration_seconds),
        last_watched_at=strftime('%Y-%m-%dT%H:%M:%f000Z','now')`).bind(userId,streamId,position,position,duration)],0));
    },
    async get(userId,streamId) {
      userId=identity(userId);streamId=identity(streamId);
      const db=client(1);
      const [rows] = await run(()=>db.batch([db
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
      .limit(1)]));
      return rows;
    },
    async count(userId,filters) {
      userId=identity(userId);validateFilters(filters);
      const db=client(1);
      const [rows] = await run(()=>db.batch([db
      .select({ total: sql<number>`COUNT(*)` })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(stream.isHidden, false),
          ...historyFilters(filters),
        ),
      )]));
    return Number(rows[0]?.total ?? 0);
    },
    async channels(userId) {
      userId=identity(userId);
      const db=client(1000);
      const [rows] = await run(()=>db.batch([db
      .select({
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        country: channel.country,
        count: sql<number>`COUNT(*)`,
      })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(and(eq(streamWatchProgress.userId, userId), eq(stream.isHidden, false)))
      .groupBy(channel.id)
      .orderBy(sql`COUNT(*) DESC`).limit(1001)]));
    return rows.map((r) => ({
      slug: r.slug,
      displayName: r.displayName,
      avatarUrl: r.avatarUrl,
      country: r.country,
      count: Number(r.count),
    }));
    },
    async list(userId,opts:WatchHistoryOptions) {
      userId=identity(userId);if(!Number.isSafeInteger(opts.limit)||opts.limit<1||opts.limit>500||!Number.isSafeInteger(opts.offset)||opts.offset<0)throw Error('Invalid history page');if(opts.filters)validateFilters(opts.filters);const cap=opts.limit,filters=opts.filters;
      const db=client(500);
      const [rows] = await run(()=>db.batch([db
      .select({
        id: streamWatchProgress.id,
        positionSeconds: streamWatchProgress.positionSeconds,
        maxPositionSeconds: streamWatchProgress.maxPositionSeconds,
        durationSeconds: streamWatchProgress.durationSeconds,
        firstWatchedAt: streamWatchProgress.firstWatchedAt,
        lastWatchedAt: streamWatchProgress.lastWatchedAt,
        // D1 batch returns keyed objects, so duplicate SQL column names would
        // be lost before Drizzle's positional decoder sees them. Alias every
        // repeated join column explicitly, even though JS field keys differ.
        streamId: sql<string>`${stream.id}`.as('stream_id'),
        streamTitle: stream.title,
        streamThumbnailUrl: stream.thumbnailUrl,
        streamPlatform: stream.platform,
        streamPlatformVideoId: stream.platformVideoId,
        streamStatus: stream.status,
        channelId: sql<string>`${channel.id}`.as('channel_id'),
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
      .offset(opts.offset ?? 0)]));
      return rows;
    },
    async delete(userId,id) {
      userId=identity(userId);id=identity(id);const db=client(0);
      await run(()=>db.batch([db.delete(streamWatchProgress).where(and(eq(streamWatchProgress.userId,userId),eq(streamWatchProgress.id,id)))]));
    },
    async clear(userId) {
      userId=identity(userId);const db=client(0);
      await run(()=>db.batch([db.delete(streamWatchProgress).where(eq(streamWatchProgress.userId,userId))]));
    },
  };
}
