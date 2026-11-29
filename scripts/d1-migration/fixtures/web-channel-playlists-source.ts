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
import {
  getDb,
  channelPlaylist,
  channelPlaylistItem,
  eq,
  and,
  desc,
  asc,
} from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError as isUndefinedTable } from '@/lib/db/undefined-table';

interface ChannelPlaylistRow {
  id: string;
  platformPlaylistId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  itemCount: number;
  refreshedAt: Date;
}

interface PlaylistItemRow {
  position: number;
  platformVideoId: string;
  title: string | null;
  thumbnailUrl: string | null;
  /** Set when the YT video matches a stream we've already ingested. */
  streamId: string | null;
}

interface PlaylistDetail {
  id: string;
  channelId: string;
  platformPlaylistId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  itemCount: number;
  refreshedAt: Date;
  items: PlaylistItemRow[];
}

/**
 * Visible playlists for a channel, sorted by item count desc (most engaged
 * first). Hidden playlists (private / deleted between refreshes) are excluded.
 */
export async function listChannelPlaylists(channelId: string): Promise<ChannelPlaylistRow[]> {
  if (skipBuildTimeQuery()) return [];
  const db = getDb();
  try {
    const rows = await db
      .select({
        id: channelPlaylist.id,
        platformPlaylistId: channelPlaylist.platformPlaylistId,
        title: channelPlaylist.title,
        description: channelPlaylist.description,
        thumbnailUrl: channelPlaylist.thumbnailUrl,
        itemCount: channelPlaylist.itemCount,
        refreshedAt: channelPlaylist.refreshedAt,
      })
      .from(channelPlaylist)
      .where(
        and(
          eq(channelPlaylist.channelId, channelId),
          eq(channelPlaylist.platform, 'youtube'),
          eq(channelPlaylist.isHidden, false),
        ),
      )
      .orderBy(desc(channelPlaylist.itemCount), asc(channelPlaylist.title));
    return rows;
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}

/**
 * Single playlist with its items, ordered by position. Returns null when the
 * playlist doesn't exist, doesn't belong to the given channel, or has been
 * hidden. Channel-scoping is enforced server-side so a guessed playlistId from
 * one channel can't surface another channel's data via crafted URLs.
 */
export async function getPlaylistForChannel(
  channelId: string,
  playlistId: string,
): Promise<PlaylistDetail | null> {
  if (skipBuildTimeQuery()) return null;
  const db = getDb();
  try {
    const meta = await db
      .select({
        id: channelPlaylist.id,
        channelId: channelPlaylist.channelId,
        platformPlaylistId: channelPlaylist.platformPlaylistId,
        title: channelPlaylist.title,
        description: channelPlaylist.description,
        thumbnailUrl: channelPlaylist.thumbnailUrl,
        itemCount: channelPlaylist.itemCount,
        refreshedAt: channelPlaylist.refreshedAt,
      })
      .from(channelPlaylist)
      .where(
        and(
          eq(channelPlaylist.id, playlistId),
          eq(channelPlaylist.channelId, channelId),
          eq(channelPlaylist.isHidden, false),
        ),
      )
      .limit(1);
    const row = meta[0];
    if (!row) return null;

    const items = await db
      .select({
        position: channelPlaylistItem.position,
        platformVideoId: channelPlaylistItem.platformVideoId,
        title: channelPlaylistItem.title,
        thumbnailUrl: channelPlaylistItem.thumbnailUrl,
        streamId: channelPlaylistItem.streamId,
      })
      .from(channelPlaylistItem)
      .where(eq(channelPlaylistItem.playlistId, playlistId))
      .orderBy(asc(channelPlaylistItem.position));

    return { ...row, items };
  } catch (err) {
    if (isUndefinedTable(err)) return null;
    throw err;
  }
}
