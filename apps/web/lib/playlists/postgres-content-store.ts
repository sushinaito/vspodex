import { getDb, and, asc, channel, channelPlaylist, channelPlaylistItem, eq, inArray, performance, song, stream, userPlaylist, userPlaylistItem, userProfile, visibleChannel, visibleStream, type DB, type UserPlaylistRepeatMode, type UserPlaylistVisibility } from '@tsukimi/db';
import {MAX_STREAM_PLAYLIST_ITEMS} from '@/lib/actions/playlists/shared';

/** Original action projections and predicates; caller owns Auth and UI policy. */
export function createPostgresPlaylistContentStore(db:DB=getDb()) {
 return {
  async streamItems(playlistId:string) {
    return db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      channelId: channel.id,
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
    .limit(MAX_STREAM_PLAYLIST_ITEMS);
  },
  async availableStream(streamId:string) {
    return db
    .select({ id: stream.id })
    .from(stream)
    .where(and(eq(stream.id, streamId), eq(stream.isHidden, false)))
    .limit(1);
  },
  async streamLists(userId:string) {
    return db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      displayOrder: userPlaylist.displayOrder,
      createdAt: userPlaylist.createdAt,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'stream')))
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt));
  },
  async streamIds(playlistIds:string[]) {
    return db
    .select({ playlistId: userPlaylistItem.playlistId, streamId: userPlaylistItem.streamId })
    .from(userPlaylistItem)
    .where(inArray(userPlaylistItem.playlistId, playlistIds))
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));
  },
  async removeStreamItem(playlistId:string,streamId:string) {
    await db
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlistId), eq(userPlaylistItem.streamId, streamId)));
  },
  async clearItems(playlistId:string) {
    await db.delete(userPlaylistItem).where(eq(userPlaylistItem.playlistId, playlistId));
  },
  async renameMusic(userId:string,playlistId:string,name:string,updatedAt:Date) {
    await db
    .update(userPlaylist)
    .set({ name: name, updatedAt: updatedAt })
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')));
  },
  async remainingMusic(userId:string) {
    return db
    .select({ id: userPlaylist.id })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))
    .limit(2);
  },
  async deleteMusic(userId:string,playlistId:string) {
    await db
    .delete(userPlaylist)
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')));
  },
  async musicSettings(userId:string,playlistId:string,repeatMode:UserPlaylistRepeatMode|undefined,shuffleEnabled:boolean|undefined,updatedAt:Date) {
    await db
    .update(userPlaylist)
    .set({
      repeatMode: repeatMode,
      shuffleEnabled: shuffleEnabled,
      updatedAt: updatedAt,
    })
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')));
  },
  async availablePerformance(performanceId:string) {
    return db
    .select({ id: performance.id })
    .from(performance)
    .where(and(eq(performance.id, performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true)))
    .limit(1);
  },
  async removeMusicItem(playlistId:string,performanceId:string) {
    await db
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlistId), eq(userPlaylistItem.performanceId, performanceId)));
  },
  async musicLists(userId:string) {
    return db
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
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt));
  },
  async musicItems(playlistIds:string[]) {
    return db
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
      channelId: channel.id,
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
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));
  },
  async sharing(userId:string,playlistId:string,description:string|null,visibility:UserPlaylistVisibility,shareToken:string|null,publishedAt:Date|null,updatedAt:Date) {
    return db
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
    });
  },
  async tokenExists(token:string) {
    return db
      .select({ id: userPlaylist.id })
      .from(userPlaylist)
      .where(eq(userPlaylist.shareToken, token))
      .limit(1);
  },
  async sharedPlaylist(token: string) {
    // Authorization and items must use the same snapshot through revocation.
    return db.transaction(async tx => {
      const [playlist] = await tx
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
        .where(and(
          eq(userPlaylist.shareToken, token),
          eq(userPlaylist.visibility, 'unlisted'),
          eq(userPlaylist.playlistType, 'music'),
        ))
        .limit(1);
      if (!playlist) return null;

      const items = await tx
        .select({
          addedAt: userPlaylistItem.addedAt,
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
        .from(userPlaylistItem)
        .innerJoin(performance, eq(performance.id, userPlaylistItem.performanceId))
        .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
        .leftJoin(song, eq(song.id, performance.songId))
        .where(
          and(
            eq(userPlaylistItem.playlistId, playlist.id),
            eq(performance.reviewStatus, 'approved'),
            eq(performance.isActive, true),
            visibleChannel,
          ),
        )
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));
      return { playlist, items };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  },
  async matchingMusic(videoIds:string[]) {
    return db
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
    ));
  },
  async matchingStreams(videoIds:string[]) {
    return db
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
    ));
  },
  async channelMeta(channelPlaylistId:string) {
    return db
    .select({
      id: channelPlaylist.id,
      title: channelPlaylist.title,
      isHidden: channelPlaylist.isHidden,
    })
    .from(channelPlaylist)
    .where(eq(channelPlaylist.id, channelPlaylistId))
    .limit(1);
  },
  async channelItems(channelPlaylistId:string) {
    return db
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
    .orderBy(asc(channelPlaylistItem.position));
  },
  async exportHeader(userId:string,playlistId:string) {
    return db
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
    .limit(1);
  },
  async exportMusic(playlistId:string) {
    return db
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
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));
  },
  async exportStreams(playlistId:string) {
    return db
        .select({
          platform: stream.platform,
          platformVideoId: stream.platformVideoId,
          canonicalTitle: stream.title,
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
        .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));
  },
 };
}
