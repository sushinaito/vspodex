/**
 * Read-side queries for streamer-curated YouTube playlists.
 *
 * Snapshot tables (channel_playlist + channel_playlist_item) are populated by
 * apps/worker/src/cli/refresh-channel-playlists.ts on a daily cadence. The
 * channel page tab reads from these tables; visitors never hit the YouTube API.
 *
 * 42P01 (undefined_table) handling is consistent with the rest of /lib —
 * graceful fallback to an empty result so the page degrades to "no playlists
 * yet" before the migration has been applied to the environment.
 */
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { getChannelPlaylistReadStore } from '@/lib/channel-playlists/read-store';
import type { ChannelPlaylistRow, PlaylistDetail } from './read-store';

/** Visible YouTube playlists for this channel, with the source ordering. */
export async function listChannelPlaylists(channelId: string): Promise<ChannelPlaylistRow[]> {
  if (skipBuildTimeQuery()) return [];
  return getChannelPlaylistReadStore().list(channelId);
}

/** The store enforces channel ownership and visibility for metadata and items. */
export async function getPlaylistForChannel(channelId: string, playlistId: string): Promise<PlaylistDetail | null> {
  if (skipBuildTimeQuery()) return null;
  return getChannelPlaylistReadStore().detail(channelId, playlistId);
}
