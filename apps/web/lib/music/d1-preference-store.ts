import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,performance,song,userMusicPreference,channel,eq,and,sql,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {MusicPreferenceStore,PreferenceInput} from './preference-store';
const utf8=new TextEncoder();
function identity(v:string) {if(typeof v!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v))throw Error('Invalid music preference identity');return v.toLowerCase();}
function bound(v:unknown) {if(utf8.encode(JSON.stringify(v)).byteLength>16384)throw Error('Music preference command exceeds16KiB');}
function integer(v:number,max:number,min=0) {if(!Number.isInteger(v)||v<min||v>max)throw Error('Invalid music preference value');}
/** Explicit native binding; one statement per existing operation, no retry/fallback. */
export function createD1MusicPreferenceStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):MusicPreferenceStore {
 createD1Db(binding as AnyD1Database);
 const client=(maxRows:number,readOnly:boolean)=>createD1Db({prepare:binding.prepare.bind(binding),batch:async statements=>{
  const rows=await binding.batch(statements);
  if(!Array.isArray(rows)||rows.length!==1||utf8.encode(JSON.stringify(rows)).byteLength>65536||rows.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0||(readOnly&&r.meta.rows_written!==0)))throw Error('Invalid or over-bound music preference receipt');
  return rows;
 }} as AnyD1Database);
 const run=<T>(work:()=>Promise<T>)=>withD1YouTubeCommit(5000,work,currentQueryAbortSignal());
 return {
  async eligible(performanceId:string) {
    performanceId=identity(performanceId);bound([performanceId]);

    const db=client(1,true);
    const [rows]=await run(()=>db.batch([db.select({ id: performance.id }).from(performance)
        .where(and(eq(performance.id, performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true))).limit(1)]));
    return rows;
  },
  async set(userId:string,input:PreferenceInput,now:Date) {
    userId=identity(userId);input={...input,performanceId:input.performanceId===null?null:identity(input.performanceId)};integer(input.volume,100);if(typeof input.autoplayEnabled!=='boolean')throw Error('Invalid autoplay preference');bound([userId,input,now]);
    const resetResumePosition = input.performanceId === null ? 0
    : sql<number>`CASE WHEN ${userMusicPreference.performanceId} IS NOT ${input.performanceId} THEN 0 ELSE ${userMusicPreference.resumePositionSeconds} END`;
const resetResumeUpdatedAt = input.performanceId === null ? now
    : sql<Date>`CASE WHEN ${userMusicPreference.performanceId} IS NOT ${input.performanceId} THEN strftime('%Y-%m-%dT%H:%M:%f000Z','now') ELSE ${userMusicPreference.resumeUpdatedAt} END`;

    const db=client(0,false);
    await run(()=>db.batch([db.insert(userMusicPreference).values({
      userId: userId, performanceId: input.performanceId,
      autoplayEnabled: input.autoplayEnabled, volume: input.volume,
      resumePositionSeconds: 0, resumeUpdatedAt: now, updatedAt: now,
    }).onConflictDoUpdate({
      target: userMusicPreference.userId,
      set: { performanceId: input.performanceId, autoplayEnabled: input.autoplayEnabled,
        volume: input.volume, resumePositionSeconds: resetResumePosition,
        resumeUpdatedAt: resetResumeUpdatedAt, updatedAt: now },
    })]));

  },
  async updateResume(userId:string,performanceId:string,positionSeconds:number,now:Date) {
    userId=identity(userId);performanceId=identity(performanceId);integer(positionSeconds,43200);bound([userId,performanceId,positionSeconds,now]);

    const db=client(1,false);
    const [rows]=await run(()=>db.batch([db.update(userMusicPreference)
      .set({ resumePositionSeconds: positionSeconds, resumeUpdatedAt: now })
      .where(and(eq(userMusicPreference.userId, userId), eq(userMusicPreference.performanceId, performanceId)))
      .returning({ userId: userMusicPreference.userId })]));
    return rows;
  },
  async insertResume(userId:string,performanceId:string,positionSeconds:number,now:Date) {
    userId=identity(userId);performanceId=identity(performanceId);integer(positionSeconds,43200);bound([userId,performanceId,positionSeconds,now]);

    const db=client(0,false);
    await run(()=>db.batch([db.insert(userMusicPreference).values({
      userId: userId, performanceId: performanceId,
      resumePositionSeconds: positionSeconds, resumeUpdatedAt: now, updatedAt: now,
    }).onConflictDoNothing({ target: userMusicPreference.userId })]));

  },
  async duration(performanceId:string) {
    performanceId=identity(performanceId);bound([performanceId]);

    const db=client(1,true);
    const [rows]=await run(()=>db.batch([db.select({ id: performance.id, durationSeconds: performance.durationSeconds }).from(performance)
      .where(and(eq(performance.id, performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true))).limit(1)]));
    return rows;
  },
  async setDuration(performanceId:string,durationSeconds:number,now:Date) {
    performanceId=identity(performanceId);integer(durationSeconds,43200,1);bound([performanceId,durationSeconds,now]);

    const db=client(0,false);
    await run(()=>db.batch([db.update(performance).set({ durationSeconds: durationSeconds, updatedAt: now })
      .where(eq(performance.id, performanceId))]));

  },
  async read(userId:string) {
    userId=identity(userId);bound([userId]);

    const db=client(1,true);
    const [rows]=await run(()=>db.batch([db
      .select({
        performanceId: userMusicPreference.performanceId,
        autoplayEnabled: userMusicPreference.autoplayEnabled,
        volume: userMusicPreference.volume,
        resumePositionSeconds: userMusicPreference.resumePositionSeconds,
        id: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        titleRaw: performance.titleRaw,
        canonicalTitle: song.canonicalTitle,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        isActive: performance.isActive,
        reviewStatus: performance.reviewStatus,
        channelId: sql<string|null>`${channel.id}`.as('joined_channel_id'),
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
        channelCountry: channel.country,
      })
      .from(userMusicPreference)
      .leftJoin(performance, eq(performance.id, userMusicPreference.performanceId))
      .leftJoin(song, eq(song.id, performance.songId))
      .leftJoin(channel, eq(channel.id, performance.primaryChannelId))
      .where(eq(userMusicPreference.userId, userId))
      .limit(1)]));
    return rows;
  },
 };
}
