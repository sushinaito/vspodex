import type { ChannelPlaylistRow, PlaylistDetail, ChannelPlaylistReadStore } from './read-store';
import {
  getDb,
  channelPlaylist,
  channelPlaylistItem,
  eq,
  and,
  desc,
  asc,
} from '@tsukimi/db';
import { isUndefinedTableError as isUndefinedTable } from '@/lib/db/undefined-table';

/**
 * Visible playlists for a channel, sorted by item count desc (most engaged
 * first). Hidden playlists (private / deleted between refreshes) are excluded.
 */
async function list(channelId: string): Promise<ChannelPlaylistRow[]> {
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
async function detail(
  channelId: string,
  playlistId: string,
): Promise<PlaylistDetail | null> {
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

export function createPostgresChannelPlaylistReadStore(): ChannelPlaylistReadStore {
  return { list, detail };
}
