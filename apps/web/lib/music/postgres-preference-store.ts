import {getDb,performance,song,userMusicPreference,channel,eq,and,sql,type DB} from '@tsukimi/db';
import type {PreferenceInput} from './preference-store';
/** Original storage operations; caller retains authorization and display policy. */
export function createPostgresMusicPreferenceStore(db:DB=getDb()) {
 return {
  async eligible(performanceId:string) {

    return db.select({ id: performance.id }).from(performance)
        .where(and(eq(performance.id, performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true))).limit(1);
  },
  async set(userId:string,input:PreferenceInput,now:Date) {
    const resetResumePosition = input.performanceId === null ? 0
    : sql<number>`CASE WHEN ${userMusicPreference.performanceId} IS DISTINCT FROM ${input.performanceId} THEN 0 ELSE ${userMusicPreference.resumePositionSeconds} END`;
const resetResumeUpdatedAt = input.performanceId === null ? now
    : sql<Date>`CASE WHEN ${userMusicPreference.performanceId} IS DISTINCT FROM ${input.performanceId} THEN now() ELSE ${userMusicPreference.resumeUpdatedAt} END`;

    await db.insert(userMusicPreference).values({
      userId: userId, performanceId: input.performanceId,
      autoplayEnabled: input.autoplayEnabled, volume: input.volume,
      resumePositionSeconds: 0, resumeUpdatedAt: now, updatedAt: now,
    }).onConflictDoUpdate({
      target: userMusicPreference.userId,
      set: { performanceId: input.performanceId, autoplayEnabled: input.autoplayEnabled,
        volume: input.volume, resumePositionSeconds: resetResumePosition,
        resumeUpdatedAt: resetResumeUpdatedAt, updatedAt: now },
    });
  },
  async updateResume(userId:string,performanceId:string,positionSeconds:number,now:Date) {

    return db.update(userMusicPreference)
      .set({ resumePositionSeconds: positionSeconds, resumeUpdatedAt: now })
      .where(and(eq(userMusicPreference.userId, userId), eq(userMusicPreference.performanceId, performanceId)))
      .returning({ userId: userMusicPreference.userId });
  },
  async insertResume(userId:string,performanceId:string,positionSeconds:number,now:Date) {

    await db.insert(userMusicPreference).values({
      userId: userId, performanceId: performanceId,
      resumePositionSeconds: positionSeconds, resumeUpdatedAt: now, updatedAt: now,
    }).onConflictDoNothing({ target: userMusicPreference.userId });
  },
  async duration(performanceId:string) {

    return db.select({ id: performance.id, durationSeconds: performance.durationSeconds }).from(performance)
      .where(and(eq(performance.id, performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true))).limit(1);
  },
  async setDuration(performanceId:string,durationSeconds:number,now:Date) {

    await db.update(performance).set({ durationSeconds: durationSeconds, updatedAt: now })
      .where(eq(performance.id, performanceId));
  },
  async read(userId:string) {

    return db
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
        channelId: channel.id,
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
      .limit(1);
  },
 };
}
