import { getDb, userFavorite, channel, eq, and, asc } from '@tsukimi/db';

export async function isUserFavorited(userProfileId: string, channelId: string): Promise<boolean> {
  const db = getDb();
  const rows = await db
    .select({ id: userFavorite.id })
    .from(userFavorite)
    .where(and(eq(userFavorite.userId, userProfileId), eq(userFavorite.channelId, channelId)))
    .limit(1);
  return rows.length > 0;
}

export interface FavoriteRow {
  id: string;
  channelId: string;
  displayOrder: number;
  channel: {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    primaryPlatform: 'youtube' | 'twitch';
  };
}

export async function listUserFavorites(userProfileId: string): Promise<FavoriteRow[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: userFavorite.id,
      channelId: userFavorite.channelId,
      displayOrder: userFavorite.displayOrder,
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
      channelPlatform: channel.primaryPlatform,
    })
    .from(userFavorite)
    .innerJoin(channel, eq(channel.id, userFavorite.channelId))
    .where(eq(userFavorite.userId, userProfileId))
    .orderBy(asc(userFavorite.displayOrder));
  return rows.map((r) => ({
    id: r.id,
    channelId: r.channelId,
    displayOrder: r.displayOrder,
    channel: {
      slug: r.channelSlug,
      displayName: r.channelDisplayName,
      avatarUrl: r.channelAvatarUrl,
      primaryPlatform: r.channelPlatform,
    },
  }));
}

/** Channel IDs only — for the home feed "favorites only" filter. */
export async function listFavoriteChannelIds(userProfileId: string): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .select({ channelId: userFavorite.channelId })
    .from(userFavorite)
    .where(eq(userFavorite.userId, userProfileId));
  return rows.map((r) => r.channelId);
}
