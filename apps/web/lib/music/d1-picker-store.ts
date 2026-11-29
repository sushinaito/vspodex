import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,performance,song,userFavorite,channel,eq,and,asc,sql,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {MusicPickerStore} from './picker-store';
const utf8=new TextEncoder();
function identity(v:string) {if(typeof v!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v))throw Error('Invalid music picker identity');return v.toLowerCase();}
function bound(v:unknown) {if(utf8.encode(JSON.stringify(v)).byteLength>65536)throw Error('Music picker input exceeds64KiB');}
const visibleChannel=and(eq(channel.isActive,true),eq(channel.reviewStatus,'approved'));
/** Explicit native read-only binding. Binary order matches the local C-locale oracle; hosted attestation gates activation. */
export function createD1MusicPickerStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):MusicPickerStore {
 createD1Db(binding as AnyD1Database);
 const client=(maxRows:number,maxBytes:number)=>createD1Db({prepare:binding.prepare.bind(binding),batch:async statements=>{
  const rows=await binding.batch(statements);
  if(!Array.isArray(rows)||rows.length!==1||utf8.encode(JSON.stringify(rows)).byteLength>maxBytes||rows.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||r.meta?.rows_written!==0))throw Error('Invalid or over-bound music picker receipt');
  return rows;
 }} as AnyD1Database);
 const run=<T>(work:()=>Promise<T>)=>withD1YouTubeCommit(5000,work,currentQueryAbortSignal());
 return {
  async favorites(userProfileId:string,channelIds:string[]) {
    if(userProfileId!==undefined)userProfileId=identity(userProfileId);if(!Array.isArray(channelIds)||channelIds.length>1000)throw Error('Invalid favorite filter');channelIds=channelIds.map(identity);bound([userProfileId,channelIds]);
    const db=client(1000,131072);

    const [rows]=await run(()=>db.batch([db
      .select({ channelId: userFavorite.channelId, displayOrder: userFavorite.displayOrder })
      .from(userFavorite)
      .where(and(
        eq(userFavorite.userId, userProfileId),
        sql`${userFavorite.channelId} IN (SELECT value FROM json_each(${JSON.stringify(channelIds)}))`,
      ))]));
    return rows;
  },
  async picker(userProfileId?:string,limit=1000) {
    if(userProfileId!==undefined)userProfileId=identity(userProfileId);if(!Number.isInteger(limit)||limit<1||limit>1001)throw Error('Invalid picker limit');bound([userProfileId,limit]);
    const db=client(1001,1048576);

  let query = db
    .select({
      id: performance.id,
      platform: performance.platform,
      platformVideoId: performance.platformVideoId,
      canonicalTitle: song.canonicalTitle,
      titleRaw: performance.titleRaw,
      thumbnailUrl: performance.thumbnailUrl,
      durationSeconds: performance.durationSeconds,
      channelId: sql<string>`${channel.id}`.as('joined_channel_id'),
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
      channelAccentColor: channel.accentColor,
      channelCountry: channel.country,
      favoriteId: userProfileId ? sql<string>`${userFavorite.id}`.as('favorite_id') : sql<string | null>`null`.as('favorite_id'),
    })
    .from(performance)
    .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
    .leftJoin(song, eq(song.id, performance.songId))
    .where(
      and(
        eq(performance.reviewStatus, 'approved'),
        eq(performance.isActive, true),
        visibleChannel,
      ),
    )
    .$dynamic();
  if (userProfileId) {
    query = query.leftJoin(
      userFavorite,
      and(eq(userFavorite.userId, userProfileId), eq(userFavorite.channelId, channel.id)),
    );
  }

    const [rows]=await run(()=>db.batch([query.orderBy(
    ...(userProfileId ? [sql`${userFavorite.displayOrder} asc nulls last`] : []),
    asc(channel.displayName),
    asc(sql`coalesce(${song.canonicalTitle}, ${performance.titleRaw})`),
  ).limit(limit)]));
    return rows;
  },
  async byChannel(slug:string) {
    if(typeof slug!=='string'||slug.includes('\0'))throw Error('Invalid artist slug');bound([slug]);
    const db=client(10000,4194304);

    const [rows]=await run(()=>db.batch([db
      .select({
        id: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        canonicalTitle: song.canonicalTitle,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        channelId: sql<string>`${channel.id}`.as('joined_channel_id'),
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
        channelCountry: channel.country,
      })
      .from(performance)
      .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
      .leftJoin(song, eq(song.id, performance.songId))
      .where(
        and(
          eq(channel.slug, slug),
          eq(performance.reviewStatus, 'approved'),
          eq(performance.isActive, true),
          visibleChannel,
        ),
      )
      .orderBy(asc(sql`coalesce(${song.canonicalTitle}, ${performance.titleRaw})`)).limit(10001)]));
    return rows;
  },
  async byId(performanceId:string) {
    performanceId=identity(performanceId);bound([performanceId]);
    const db=client(1,131072);

    const [rows]=await run(()=>db.batch([db
      .select({
        id: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        canonicalTitle: song.canonicalTitle,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        channelId: sql<string>`${channel.id}`.as('joined_channel_id'),
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
        channelCountry: channel.country,
      })
      .from(performance)
      .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
      .leftJoin(song, eq(song.id, performance.songId))
      .where(
        and(
          eq(performance.id, performanceId),
          eq(performance.reviewStatus, 'approved'),
          eq(performance.isActive, true),
          visibleChannel,
        ),
      )
      .limit(1)]));
    return rows;
  },
 };
}
