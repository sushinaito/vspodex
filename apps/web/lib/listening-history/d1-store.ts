import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,listeningEvent,performance,song,channel,eq,desc,sql,encodeJsonb,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {ListeningHistoryStore,ListeningRecord} from './store';
const utf8=new TextEncoder();
function identity(value:string) {if(typeof value!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))throw Error('Invalid listening identity');return value.toLowerCase();}
function command(input:ListeningRecord) {
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['userId','performanceId','songId','trackKey','durationMs','sinceIso'].includes(k)))throw Error('Invalid listening command');
  const result={...input,userId:identity(input.userId),performanceId:input.performanceId===null?null:identity(input.performanceId),songId:input.songId===null?null:identity(input.songId)};
  if(result.trackKey!==null&&typeof result.trackKey!=='string')throw Error('Invalid track key');
  if(result.trackKey!==null)result.trackKey=new TextDecoder().decode(utf8.encode(result.trackKey));
  if(result.durationMs!==null&&(!Number.isInteger(result.durationMs)||result.durationMs< -2147483648||result.durationMs>2147483647))throw Error('Invalid listening duration');
  if(typeof input.sinceIso!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input.sinceIso)||new Date(input.sinceIso).toISOString()!==input.sinceIso)throw Error('Invalid listening window');
  result.sinceIso=input.sinceIso.replace(/\.(\d{3})Z$/,'.$1000Z');
  if(utf8.encode(encodeJsonb(result)).byteLength>16384)throw Error('Listening input exceeds16KiB');
  return result;
}
/** Explicit native store. One atomic statement serializes the bounded snapshot
 * and insert/recycle; no interactive transaction or advisory-lock emulation. */
export function createD1ListeningHistoryStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):ListeningHistoryStore {
  createD1Db(binding as AnyD1Database);
  async function batch(statements:Parameters<typeof binding.batch>[0],maxRows:number) {
    const result=await binding.batch(statements);
    if(!Array.isArray(result)||result.length!==1||utf8.encode(JSON.stringify(result)).byteLength>524288||
      result.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows||
        !Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0))throw Error('Invalid or over-bound listening receipt');
    return result;
  }
  const run=<T>(operation:()=>Promise<T>)=>withD1YouTubeCommit(5000,operation,currentQueryAbortSignal());
  return {
    async record(input) {
      const c=command(input);
      const rows=await run(()=>batch([binding.prepare(`WITH recent AS MATERIALIZED (
        SELECT id,performance_id,song_id,track_key,played_at FROM public__listening_event WHERE user_id=?
        ORDER BY played_at DESC,id DESC LIMIT 1000
      ), dup AS (
        SELECT id FROM recent WHERE played_at>=? AND (
          (? IS NOT NULL AND performance_id=?) OR (? IS NOT NULL AND track_key=?) OR (? IS NOT NULL AND song_id=?)
        ) LIMIT 1
      ), slot AS (
        SELECT id FROM recent ORDER BY played_at DESC,id DESC LIMIT 1 OFFSET 999
      ), allowed AS (
        SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM dup) AND (SELECT COUNT(*) FROM recent WHERE played_at>=?)<60
      ) INSERT INTO public__listening_event(id,user_id,performance_id,song_id,track_key,duration_ms,played_at)
      SELECT COALESCE((SELECT id FROM slot),?),?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%f000Z','now')
      FROM allowed WHERE 1 ON CONFLICT(id) DO UPDATE SET
        performance_id=excluded.performance_id,song_id=excluded.song_id,track_key=excluded.track_key,
        duration_ms=excluded.duration_ms,played_at=excluded.played_at RETURNING id`)
        .bind(c.userId,c.sinceIso,c.performanceId,c.performanceId,c.trackKey,c.trackKey,c.songId,c.songId,c.sinceIso,
          crypto.randomUUID(),c.userId,c.performanceId,c.songId,c.trackKey,c.durationMs)],1));
      if(rows[0]!.results.some(row=>row===null||typeof row!=='object'||!('id' in row)||typeof row.id!=='string'||identity(row.id)!==row.id))throw Error('Invalid listening write receipt');
      return rows[0]!.results.length===1;
    },
    async list(userId,cap) {
      userId=identity(userId);if(!Number.isSafeInteger(cap)||cap<1||cap>100)throw Error('Invalid recent-list limit');
      const db=createD1Db({prepare:binding.prepare.bind(binding),batch:statements=>batch(statements,100)} as AnyD1Database);
      // D1 batch objects require unique SQL column names across joined tables.
      const [rows] = await run(()=>db.batch([db
      .select({
        id: listeningEvent.id,
        playedAt: listeningEvent.playedAt,
        eventPerformanceId: listeningEvent.performanceId,
        eventSongId: listeningEvent.songId,
        trackKey: listeningEvent.trackKey,
        performanceId: sql<string|null>`${performance.id}`.as('joined_performance_id'),
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        canonicalTitle: song.canonicalTitle,
        songId: sql<string|null>`${song.id}`.as('joined_song_id'),
        channelId: sql<string|null>`${channel.id}`.as('joined_channel_id'),
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
      })
      .from(listeningEvent)
      .leftJoin(performance, eq(performance.id, listeningEvent.performanceId))
      .leftJoin(song, eq(song.id, performance.songId))
      .leftJoin(channel, eq(channel.id, performance.primaryChannelId))
      .where(eq(listeningEvent.userId, userId))
      .orderBy(desc(listeningEvent.playedAt))
      .limit(cap)]));
      return rows;
    },
  };
}
