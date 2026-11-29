import type {AnyD1Database} from 'drizzle-orm/d1';
import type {SQLWrapper} from 'drizzle-orm';
import { createD1Db, and, asc, channel, channelPlaylist, channelPlaylistItem, eq, or, ne, performance, song, stream, userPlaylist, userPlaylistItem, userProfile, sql, withD1YouTubeCommit } from '@tsukimi/db/d1';
import { currentQueryAbortSignal, type UserPlaylistRepeatMode, type UserPlaylistVisibility } from '@tsukimi/db';
import {MAX_STREAM_PLAYLIST_ITEMS} from '@/lib/actions/playlists/shared';
import type {PlaylistContentStore} from './content-store';
const utf8=new TextEncoder();
function identity(value:string) {if(typeof value!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))throw Error('Invalid playlist identity');return value.toLowerCase();}
function bound(value:unknown) {if(utf8.encode(JSON.stringify(value)).byteLength>65536)throw Error('Playlist command exceeds64KiB');}
function inArray(column:SQLWrapper,values:string[]) {return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;}
const visibleChannel=and(eq(channel.isActive,true),eq(channel.reviewStatus,'approved'))!;
// PostgreSQL LIKE is case-sensitive. A binary prefix comparison preserves it
// without changing the SQLite connection's LIKE behavior globally.
const visibleStream=and(eq(stream.isHidden,false),visibleChannel,or(ne(stream.platform,'twitch'),sql`substr(${stream.platformVideoId},1,9) <> 'schedule:'`))!;

/** One finite native statement per original query; no source fallback/retry. */
export function createD1PlaylistContentStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):PlaylistContentStore {
 createD1Db(binding as AnyD1Database);
 const checkedClient=(limits:ReadonlyArray<{cap:number;bytes:number}>,readOnly:boolean)=>createD1Db({prepare:binding.prepare.bind(binding),batch:async statements=>{
  const rows=await binding.batch(statements);
  if(!Array.isArray(rows)||rows.length!==limits.length||rows.some((row,index)=>{
   const {cap,bytes}=limits[index]!;
   return row?.success!==true||!Array.isArray(row.results)||row.results.length>cap
    ||!Number.isSafeInteger(row.meta?.rows_read)||row.meta.rows_read<0
    ||!Number.isSafeInteger(row.meta?.rows_written)||row.meta.rows_written<0
    ||(readOnly&&row.meta.rows_written!==0)||utf8.encode(JSON.stringify([row])).byteLength>bytes;
  }))throw Error('Invalid or over-bound playlist content receipt');
  return rows;
 }} as AnyD1Database);
 const client=(cap:number,bytes:number,readOnly:boolean)=>checkedClient([{cap,bytes}],readOnly);
 const run=<T>(work:()=>Promise<T>)=>withD1YouTubeCommit(5000,work,currentQueryAbortSignal());
 return {
  async streamItems(playlistId:string) {
    playlistId=identity(playlistId);bound([playlistId]);
    const db=client(50,1048576,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      channelId: sql<string>`${channel.id}`.as('joined_channel_id'),
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
      addedAt: userPlaylistItem.addedAt,
    })
    .from(userPlaylistItem)
    .innerJoin(stream, eq(stream.id, userPlaylistItem.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(eq(userPlaylistItem.playlistId, playlistId), eq(stream.isHidden, false)))
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt))
    .limit(MAX_STREAM_PLAYLIST_ITEMS)]));
    return rows;
  },
  async availableStream(streamId:string) {
    streamId=identity(streamId);bound([streamId]);
    const db=client(1,131072,true);
    const [rows]= await run(()=>db.batch([db
    .select({ id: stream.id })
    .from(stream)
    .where(and(eq(stream.id, streamId), eq(stream.isHidden, false)))
    .limit(1)]));
    return rows;
  },
  async streamLists(userId:string) {
    userId=identity(userId);bound([userId]);
    const db=client(50,131072,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      displayOrder: userPlaylist.displayOrder,
      createdAt: userPlaylist.createdAt,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'stream')))
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt)).limit(51)]));
    return rows;
  },
  async streamIds(playlistIds:string[]) {
    if(!Array.isArray(playlistIds)||playlistIds.length>50)throw Error('Invalid playlist list');playlistIds=playlistIds.map(identity);bound([playlistIds]);
    const db=client(2500,1048576,true);
    const [rows]= await run(()=>db.batch([db
    .select({ playlistId: userPlaylistItem.playlistId, streamId: userPlaylistItem.streamId })
    .from(userPlaylistItem)
    .where(inArray(userPlaylistItem.playlistId, playlistIds))
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt)).limit(2501)]));
    return rows;
  },
  async removeStreamItem(playlistId:string,streamId:string) {
    playlistId=identity(playlistId);streamId=identity(streamId);bound([playlistId,streamId]);
    const db=client(0,131072,false);
    await  run(()=>db.batch([db
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlistId), eq(userPlaylistItem.streamId, streamId)))]));

  },
  async clearItems(playlistId:string) {
    playlistId=identity(playlistId);bound([playlistId]);
    const db=client(0,131072,false);
    await  run(()=>db.batch([db.delete(userPlaylistItem).where(eq(userPlaylistItem.playlistId, playlistId))]));

  },
  async renameMusic(userId:string,playlistId:string,name:string,updatedAt:Date) {
    userId=identity(userId);playlistId=identity(playlistId);bound([userId,playlistId,name,updatedAt]);
    const db=client(0,131072,false);
    await  run(()=>db.batch([db
    .update(userPlaylist)
    .set({ name: name, updatedAt: updatedAt })
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))]));

  },
  async remainingMusic(userId:string) {
    userId=identity(userId);bound([userId]);
    const db=client(2,131072,true);
    const [rows]= await run(()=>db.batch([db
    .select({ id: userPlaylist.id })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))
    .limit(2)]));
    return rows;
  },
  async deleteMusic(userId:string,playlistId:string) {
    userId=identity(userId);playlistId=identity(playlistId);bound([userId,playlistId]);
    const db=client(0,131072,false);
    await  run(()=>db.batch([db
    .delete(userPlaylist)
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))]));

  },
  async musicSettings(userId:string,playlistId:string,repeatMode:UserPlaylistRepeatMode|undefined,shuffleEnabled:boolean|undefined,updatedAt:Date) {
    userId=identity(userId);playlistId=identity(playlistId);bound([userId,playlistId,repeatMode,shuffleEnabled,updatedAt]);
    const db=client(0,131072,false);
    await  run(()=>db.batch([db
    .update(userPlaylist)
    .set({
      repeatMode: repeatMode,
      shuffleEnabled: shuffleEnabled,
      updatedAt: updatedAt,
    })
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))]));

  },
  async availablePerformance(performanceId:string) {
    performanceId=identity(performanceId);bound([performanceId]);
    const db=client(1,131072,true);
    const [rows]= await run(()=>db.batch([db
    .select({ id: performance.id })
    .from(performance)
    .where(and(eq(performance.id, performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true)))
    .limit(1)]));
    return rows;
  },
  async removeMusicItem(playlistId:string,performanceId:string) {
    playlistId=identity(playlistId);performanceId=identity(performanceId);bound([playlistId,performanceId]);
    const db=client(0,131072,false);
    await  run(()=>db.batch([db
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlistId), eq(userPlaylistItem.performanceId, performanceId)))]));

  },
  async musicLists(userId:string) {
    userId=identity(userId);bound([userId]);
    const db=client(50,131072,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      description: userPlaylist.description,
      visibility: userPlaylist.visibility,
      shareToken: userPlaylist.shareToken,
      publishedAt: userPlaylist.publishedAt,
      importSource: userPlaylist.importSource,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
      createdAt: userPlaylist.createdAt,
      updatedAt: userPlaylist.updatedAt,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt)).limit(51)]));
    return rows;
  },
  async musicItems(playlistIds:string[]) {
    if(!Array.isArray(playlistIds)||playlistIds.length>50)throw Error('Invalid playlist list');playlistIds=playlistIds.map(identity);bound([playlistIds]);
    const db=client(10000,16777216,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      playlistId: userPlaylistItem.playlistId,
      addedAt: userPlaylistItem.addedAt,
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
    .from(userPlaylistItem)
    .innerJoin(performance, eq(performance.id, userPlaylistItem.performanceId))
    .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
    .leftJoin(song, eq(song.id, performance.songId))
    .where(
      and(
        inArray(userPlaylistItem.playlistId, playlistIds),
        eq(performance.reviewStatus, 'approved'),
        eq(performance.isActive, true),
        // is_active ONLY — deliberately NOT the `visibleChannel` pair. This is
        // the owner's own view of their own playlists (listMusicPlaylistsAction
        // passes session.profile.id), not a public surface. Adding the
        // review_status gate would silently drop tracks whose channel an admin
        // parked at `pending` during a licence recheck, leaving the rendered
        // list shorter than the stored user_playlist_item rows — which the BGM
        // player's index/repeat walk then treats as the whole playlist. The
        // public read paths (readSharedMusicPlaylist, the export route) do
        // apply the full gate.
        eq(channel.isActive, true),
      ),
    )
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt)).limit(10001)]));
    return rows;
  },
  async sharing(userId:string,playlistId:string,description:string|null,visibility:UserPlaylistVisibility,shareToken:string|null,publishedAt:Date|null,updatedAt:Date) {
    userId=identity(userId);playlistId=identity(playlistId);bound([userId,playlistId,description,visibility,shareToken,publishedAt,updatedAt]);
    const db=client(1,131072,false);
    const [rows]= await run(()=>db.batch([db
    .update(userPlaylist)
    .set({
      description: description,
      visibility: visibility,
      shareToken,
      publishedAt: publishedAt,
      updatedAt: updatedAt,
    })
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))
    .returning({
      visibility: userPlaylist.visibility,
      shareToken: userPlaylist.shareToken,
      description: userPlaylist.description,
      publishedAt: userPlaylist.publishedAt,
    })]));
    return rows;
  },
  async tokenExists(token:string) {
    bound([token]);
    const db=client(1,131072,true);
    const [rows]= await run(()=>db.batch([db
      .select({ id: userPlaylist.id })
      .from(userPlaylist)
      .where(eq(userPlaylist.shareToken, token))
      .limit(1)]));
    return rows;
  },
  async sharedPlaylist(token:string) {
    bound([token]);
    const db=checkedClient([{cap:1,bytes:131072},{cap:200,bytes:1048576}],true);
    const authorization=and(
      eq(userPlaylist.shareToken, token),
      eq(userPlaylist.visibility, 'unlisted'),
      eq(userPlaylist.playlistType, 'music'),
    );
    const authorizedPlaylist=db.select({id:userPlaylist.id}).from(userPlaylist).where(authorization);
    const header=db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      description: userPlaylist.description,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
      ownerUsername: userProfile.username,
      ownerDisplayName: userProfile.displayName,
      ownerAvatarUrl: userProfile.avatarUrl,
    })
    .from(userPlaylist)
    .innerJoin(userProfile, eq(userProfile.id, userPlaylist.userId))
    .where(authorization)
    .limit(1);
    const tracks=db
    .select({
      addedAt: userPlaylistItem.addedAt,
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
    .from(userPlaylistItem)
    .innerJoin(performance, eq(performance.id, userPlaylistItem.performanceId))
    .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
    .leftJoin(song, eq(song.id, performance.songId))
    .where(
      and(
        eq(userPlaylistItem.playlistId, sql`(${authorizedPlaylist})`),
        eq(performance.reviewStatus, 'approved'),
        eq(performance.isActive, true),
        visibleChannel,
      ),
    )
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt)).limit(201);
    // D1 runs both statements in one transaction. An in-flight read sees the
    // same share state as the items, even if a private edit commits next.
    const [[playlist],items]=await run(()=>db.batch([header,tracks]));
    return playlist ? {playlist,items} : null;
  },
  async matchingMusic(videoIds:string[]) {
    if(!Array.isArray(videoIds)||videoIds.length>200||videoIds.some(id=>typeof id!=='string'||id.length>160))throw Error('Invalid playlist references');bound([videoIds]);
    const db=client(400,1048576,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      id: performance.id,
      platform: performance.platform,
      platformVideoId: performance.platformVideoId,
      canonicalTitle: song.canonicalTitle,
      titleRaw: performance.titleRaw,
      thumbnailUrl: performance.thumbnailUrl,
      channelDisplayName: channel.displayName,
    })
    .from(performance)
    .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
    .leftJoin(song, eq(song.id, performance.songId))
    .where(and(
      inArray(performance.platformVideoId, videoIds),
      eq(performance.reviewStatus, 'approved'),
      eq(performance.isActive, true),
      visibleChannel,
    )).limit(401)]));
    return rows;
  },
  async matchingStreams(videoIds:string[]) {
    if(!Array.isArray(videoIds)||videoIds.length>200||videoIds.some(id=>typeof id!=='string'||id.length>160))throw Error('Invalid playlist references');bound([videoIds]);
    const db=client(400,1048576,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      channelDisplayName: channel.displayName,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(
      inArray(stream.platformVideoId, videoIds),
      visibleStream,
    )).limit(401)]));
    return rows;
  },
  async channelMeta(channelPlaylistId:string) {
    channelPlaylistId=identity(channelPlaylistId);bound([channelPlaylistId]);
    const db=client(1,131072,true);
    const [rows]= await run(()=>db.batch([db
    .select({
      id: channelPlaylist.id,
      title: channelPlaylist.title,
      isHidden: channelPlaylist.isHidden,
    })
    .from(channelPlaylist)
    .where(eq(channelPlaylist.id, channelPlaylistId))
    .limit(1)]));
    return rows;
  },
  async channelItems(channelPlaylistId:string) {
    channelPlaylistId=identity(channelPlaylistId);bound([channelPlaylistId]);
    const db=client(10000,1048576,true);
    const [rows]= await run(()=>db.batch([db
    .select({ streamId: stream.id })
    .from(channelPlaylistItem)
    .innerJoin(stream, eq(stream.id, channelPlaylistItem.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(
      and(
        eq(channelPlaylistItem.playlistId, channelPlaylistId),
        visibleStream,
      ),
    )
    .orderBy(asc(channelPlaylistItem.position)).limit(10001)]));
    return rows;
  },
  async exportHeader(userId:string,playlistId:string) {
    playlistId=identity(playlistId);userId=identity(userId);
    const db=client(1,1048576,true);
    const [rows]=await run(()=>db.batch([db
    .select({
      id: userPlaylist.id,
      playlistType: userPlaylist.playlistType,
      name: userPlaylist.name,
      description: userPlaylist.description,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId)))
    .limit(1)]));
    return rows;
  },
  async exportMusic(playlistId:string) {
    playlistId=identity(playlistId);
    const db=client(200,1048576,true);
    const [rows]=await run(()=>db.batch([db
        .select({
          platform: performance.platform,
          platformVideoId: performance.platformVideoId,
          canonicalTitle: song.canonicalTitle,
          titleRaw: performance.titleRaw,
          channelDisplayName: channel.displayName,
        })
        .from(userPlaylistItem)
        .innerJoin(performance, eq(performance.id, userPlaylistItem.performanceId))
        .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
        .leftJoin(song, eq(song.id, performance.songId))
        .where(and(
          eq(userPlaylistItem.playlistId, playlistId),
          eq(performance.reviewStatus, 'approved'),
          eq(performance.isActive, true),
          visibleChannel,
        ))
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt)).limit(201)]));
    return rows;
  },
  async exportStreams(playlistId:string) {
    playlistId=identity(playlistId);
    const db=client(50,1048576,true);
    const [rows]=await run(()=>db.batch([db
        .select({
          platform: stream.platform,
          platformVideoId: stream.platformVideoId,
          canonicalTitle: sql<string>`${stream.title}`.as('canonical_title'),
          titleRaw: stream.title,
          channelDisplayName: channel.displayName,
        })
        .from(userPlaylistItem)
        .innerJoin(stream, eq(stream.id, userPlaylistItem.streamId))
        .innerJoin(channel, eq(channel.id, stream.channelId))
        .where(and(
          eq(userPlaylistItem.playlistId, playlistId),
          visibleStream,
        ))
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt)).limit(51)]));
    return rows;
  },
 };
}
