import { and, channelPlaylist, channelPlaylistItem, eq, notInArray, sql } from '@tsukimi/db';
import type { db } from './db';

type Item = typeof channelPlaylistItem.$inferInsert;
/** The caller must supply the successfully fetched, authoritative bounded
 * snapshot. Positions, not video IDs, are identities: repeats are legitimate.
 */
export async function reconcilePlaylistItems(dbi: ReturnType<typeof db>, playlistId: string, items: Item[], signal: AbortSignal) {
  signal.throwIfAborted();
  if (items.length > 200 || new Set(items.map((r) => r.position)).size !== items.length
    || items.some((r) => r.playlistId !== playlistId || !Number.isInteger(r.position) || r.position < 0 || !r.platformVideoId)) {
    throw new Error('Invalid authoritative playlist snapshot');
  }
  return dbi.transaction(async (tx) => {
    // A second refresh waits before taking its child-table snapshot. Keeping
    // the lock and writes in separate statements gives READ COMMITTED a fresh
    // snapshot after the first writer commits.
    const parent = await tx.select({ id: channelPlaylist.id }).from(channelPlaylist)
      .where(eq(channelPlaylist.id, playlistId)).for('update');
    if (!parent.length) throw new Error('Playlist disappeared before reconciliation');
    signal.throwIfAborted();
    const removed = await tx.delete(channelPlaylistItem).where(and(
      eq(channelPlaylistItem.playlistId, playlistId),
      items.length ? notInArray(channelPlaylistItem.position, items.map((r) => r.position)) : undefined,
    )).returning({ position: channelPlaylistItem.position });
    let changed = 0;
    if (items.length) {
      signal.throwIfAborted();
      const written = await tx.insert(channelPlaylistItem).values(items).onConflictDoUpdate({
        target: [channelPlaylistItem.playlistId, channelPlaylistItem.position],
        set: {
          platformVideoId: sql`excluded.platform_video_id`, title: sql`excluded.title`,
          thumbnailUrl: sql`excluded.thumbnail_url`, streamId: sql`excluded.stream_id`,
        },
        setWhere: sql`(channel_playlist_item.platform_video_id,channel_playlist_item.title,channel_playlist_item.thumbnail_url,channel_playlist_item.stream_id)
          IS DISTINCT FROM (excluded.platform_video_id,excluded.title,excluded.thumbnail_url,excluded.stream_id)`,
      }).returning({ position: channelPlaylistItem.position });
      changed = written.length;
    }
    signal.throwIfAborted();
    return { changed, removed: removed.length };
  });
}
