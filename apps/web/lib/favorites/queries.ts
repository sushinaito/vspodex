import { getFavoriteStore } from '@/lib/favorites/store';

export async function isUserFavorited(userProfileId: string, channelId: string): Promise<boolean> {
  return (await getFavoriteStore().find(userProfileId, channelId)).length > 0;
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
  const rows = await getFavoriteStore().list(userProfileId);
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
  return (await getFavoriteStore().listIds(userProfileId)).map((r) => r.channelId);
}
