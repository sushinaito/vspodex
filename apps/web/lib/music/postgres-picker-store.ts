import {getDb,performance,song,userFavorite,channel,eq,inArray,and,asc,sql,visibleChannel,type DB} from '@tsukimi/db';
/** Original queries, with rendering, cache and user policy in the caller. */
export function createPostgresMusicPickerStore(db:DB=getDb()) {
 return {
  async favorites(userProfileId:string,channelIds:string[]) {
return db
      .select({ channelId: userFavorite.channelId, displayOrder: userFavorite.displayOrder })
      .from(userFavorite)
      .where(and(
        eq(userFavorite.userId, userProfileId),
        inArray(userFavorite.channelId, channelIds),
      ));
  },
  async picker(userProfileId?:string,limit=1000) {

  let query = db
    .select({
      id: performance.id,
      platform: performance.platform,
      platformVideoId: performance.platformVideoId,
      canonicalTitle: song.canonicalTitle,
      titleRaw: performance.titleRaw,
      thumbnailUrl: performance.thumbnailUrl,
      durationSeconds: performance.durationSeconds,
      channelId: channel.id,
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
      channelAccentColor: channel.accentColor,
      channelCountry: channel.country,
      favoriteId: userProfileId ? userFavorite.id : sql<string | null>`null`,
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
  return query.orderBy(
    ...(userProfileId ? [sql`${userFavorite.displayOrder} asc nulls last`] : []),
    asc(channel.displayName),
    asc(sql`coalesce(${song.canonicalTitle}, ${performance.titleRaw})`),
  ).limit(limit);
  },
  async byChannel(slug:string) {
return db
      .select({
        id: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        canonicalTitle: song.canonicalTitle,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        channelId: channel.id,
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
      .orderBy(asc(sql`coalesce(${song.canonicalTitle}, ${performance.titleRaw})`));
  },
  async byId(performanceId:string) {
return db
      .select({
        id: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        canonicalTitle: song.canonicalTitle,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        channelId: channel.id,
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
      .limit(1);
  },
 };
}
