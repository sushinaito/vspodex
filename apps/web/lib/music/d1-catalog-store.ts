import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,song,performance,channel,eq,and,desc,asc,sql,inArray,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {SongCatalogStore} from './catalog-store';
const PAGE_SIZE=48,utf8=new TextEncoder();
function identity(v:string) {if(typeof v!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v))throw Error('Invalid song identity');return v.toLowerCase();}
function bound(v:unknown) {if(utf8.encode(JSON.stringify(v)).byteLength>16384)throw Error('Song catalog input exceeds16KiB');}
function int4(value:unknown) {if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>2147483647)throw Error('Song count exceeds source int4');return value;}
// Original raw MIN(timestamptz) has no Date decoder: preserve its UTC PostgreSQL
// string (including microseconds), while direct timestamp columns decode to Date.
const firstReleasedAt=sql<Date|null>`CASE WHEN min(${performance.releasedAt}) IS NULL THEN NULL ELSE
 replace(substr(min(${performance.releasedAt}),1,19),'T',' ') ||
 CASE WHEN substr(min(${performance.releasedAt}),21,6)='000000' THEN '' ELSE '.'||rtrim(substr(min(${performance.releasedAt}),21,6),'0') END || '+00' END`.as('first_released_at');
/** Explicit native binding; zero writes and no retry or source fallback. */
export function createD1SongCatalogStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):SongCatalogStore {
 createD1Db(binding as AnyD1Database);
 const client=(maxRows:number[],maxBytes:number)=>createD1Db({prepare:binding.prepare.bind(binding),batch:async statements=>{
  const rows=await binding.batch(statements);
  if(!Array.isArray(rows)||rows.length!==maxRows.length||utf8.encode(JSON.stringify(rows)).byteLength>maxBytes||rows.some((r,i)=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows[i]!||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||r.meta?.rows_written!==0))throw Error('Invalid or over-bound song catalog receipt');
  return rows;
 }} as AnyD1Database);
 const run=<T>(work:()=>Promise<T>)=>withD1YouTubeCommit(5000,work,currentQueryAbortSignal());
 return {
  async index() {
    bound([]);
    const db=client([10000],2097152);
    const [rows]=await run(()=>db.batch([db
        .select({
          id: song.id,
          title: song.canonicalTitle,
          artist: song.originalArtist,
          songType: song.songType,
          isVspoOriginal: song.isVspoOriginal,
          performanceCount: sql<number>`count(${performance.id})`.mapWith(int4),
        })
        .from(song)
        // INNER JOIN + the approved/active filter is the same visibility rule
        // `listSongsForBrowse` uses, so a search hit always lands on a page
        // with something on it.
        .innerJoin(performance, eq(performance.songId, song.id))
        .where(and(eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true)))
        .groupBy(song.id)
        .orderBy(desc(sql`count(${performance.id})`), asc(song.canonicalTitle), asc(song.id)).limit(10001)]));
    return rows;
  },
  async matched(ids:string[]) {
    if(!Array.isArray(ids)||ids.length>48)throw Error('Too many matched songs');ids=ids.map(identity);bound([ids]);
    const db=client([48],524288);
    const [rows]=await run(()=>db.batch([db
      .select({
        id: song.id,
        canonicalTitle: song.canonicalTitle,
        romanizedTitle: song.romanizedTitle,
        originalArtist: song.originalArtist,
        songType: song.songType,
        releaseYear: song.releaseYear,
        isVspoOriginal: song.isVspoOriginal,
        performanceCount: sql<number>`count(${performance.id})`.mapWith(int4),
        firstReleasedAt,
      })
      .from(song)
      .innerJoin(performance, eq(performance.songId, song.id))
      .where(and(...[eq(performance.reviewStatus, 'approved'),eq(performance.isActive, true)],inArray(song.id,ids)))
      .groupBy(song.id)]));
    return rows;
  },
  async browse(offset:number) {
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('Invalid song browse offset');bound([offset]);
    const db=client([48,1],524288);
    const rows=await run(()=>db.batch([
      db
        .select({
          id: song.id,
          canonicalTitle: song.canonicalTitle,
          romanizedTitle: song.romanizedTitle,
          originalArtist: song.originalArtist,
          songType: song.songType,
          releaseYear: song.releaseYear,
          isVspoOriginal: song.isVspoOriginal,
          performanceCount: sql<number>`count(${performance.id})`.mapWith(int4),
          firstReleasedAt,
        })
        .from(song)
        .innerJoin(performance, eq(performance.songId, song.id))
        .where(and(...[eq(performance.reviewStatus, 'approved'),eq(performance.isActive, true)]))
        .groupBy(song.id)
        .orderBy(desc(sql`count(${performance.id})`), asc(song.canonicalTitle), asc(song.id))
        .limit(PAGE_SIZE)
        .offset(offset),
      db
        .select({ n: sql<number>`count(distinct ${song.id})`.mapWith(int4) })
        .from(song)
        .innerJoin(performance, eq(performance.songId, song.id))
        .where(and(...[eq(performance.reviewStatus, 'approved'),eq(performance.isActive, true)])),
    ]));
    return rows;
  },
  async detail(songId:string) {
    songId=identity(songId);bound([songId]);
    const db=client([1],1048576);
    const [rows]=await run(()=>db.batch([db
      .select({
        id: song.id,
        canonicalTitle: song.canonicalTitle,
        romanizedTitle: song.romanizedTitle,
        originalArtist: song.originalArtist,
        songType: song.songType,
        releaseYear: song.releaseYear,
        language: song.language,
        isVspoOriginal: song.isVspoOriginal,
        notes: song.notes,
      })
      .from(song)
      .where(eq(song.id, songId))
      .limit(1)]));
    return rows;
  },
  async performances(songId:string) {
    songId=identity(songId);bound([songId]);
    const db=client([10000],4194304);
    const [rows]=await run(()=>db.batch([db
      .select({
        id: performance.id,
        performanceType: performance.performanceType,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        releasedAt: performance.releasedAt,
        durationSeconds: performance.durationSeconds,
        channelId: sql<string>`${channel.id}`.as('joined_channel_id'),
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
      })
      .from(performance)
      .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
      .where(
        and(
          eq(performance.songId, songId),
          eq(performance.reviewStatus, 'approved'),
          eq(performance.isActive, true),
        ),
      )
      .orderBy(desc(performance.releasedAt)).limit(10001)]));
    return rows;
  },
 };
}
