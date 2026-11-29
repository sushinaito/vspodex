import type { AnyD1Database } from 'drizzle-orm/d1';
import { currentQueryAbortSignal } from '@tsukimi/db';
import { createD1Db, channelPlaylist, channelPlaylistItem, eq, and, asc, desc, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { ChannelPlaylistReadStore } from './read-store';

const utf8 = new TextEncoder();
const LIST_LIMIT = 1000;
const ITEM_LIMIT = 10000;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
const projection = {
  id: channelPlaylist.id,
  platformPlaylistId: channelPlaylist.platformPlaylistId,
  title: channelPlaylist.title,
  description: channelPlaylist.description,
  thumbnailUrl: channelPlaylist.thumbnailUrl,
  itemCount: channelPlaylist.itemCount,
  refreshedAt: channelPlaylist.refreshedAt,
};
function identity(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw Error('Invalid channel-playlist identity');
  }
  return value.toLowerCase();
}

/** Explicit native binding. Source cardinality/collation attestation gates activation. */
export function createD1ChannelPlaylistReadStore(binding: Pick<AnyD1Database, 'prepare' | 'batch'>): ChannelPlaylistReadStore {
  createD1Db(binding as AnyD1Database);
  const run = <T>(work: () => Promise<T>) => withD1YouTubeCommit(5000, work, currentQueryAbortSignal());
  const client = (limits: number[]) => createD1Db({
    prepare: binding.prepare.bind(binding),
    batch: async statements => {
      const receipts = await binding.batch(statements);
      if (!Array.isArray(receipts) || receipts.length !== limits.length
        || utf8.encode(JSON.stringify(receipts)).byteLength > MAX_RECEIPT_BYTES
        || receipts.some((r, i) => r?.success !== true || !Array.isArray(r.results) || r.results.length > limits[i]!
          || !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0
          || r.meta?.rows_written !== 0 || !Number.isSafeInteger(r.meta?.size_after) || r.meta.size_after < 0)) {
        throw Error('Invalid or over-bound channel-playlist receipt');
      }
      return receipts;
    },
  } as AnyD1Database);
  return {
    async list(channelId) {
      channelId = identity(channelId);
      const db = client([LIST_LIMIT]);
      const [rows] = await run(() => db.batch([db.select(projection).from(channelPlaylist)
        .where(and(eq(channelPlaylist.channelId, channelId), eq(channelPlaylist.platform, 'youtube'), eq(channelPlaylist.isHidden, false)))
        .orderBy(desc(channelPlaylist.itemCount), asc(channelPlaylist.title)).limit(LIST_LIMIT + 1)]));
      return rows;
    },
    async detail(channelId, playlistId) {
      channelId = identity(channelId); playlistId = identity(playlistId);
      const db = client([1, ITEM_LIMIT]);
      const visible = and(eq(channelPlaylist.id, playlistId), eq(channelPlaylist.channelId, channelId), eq(channelPlaylist.isHidden, false));
      // One read snapshot; neither statement exposes items from a hidden or
      // foreign channel, even when a refresh changes visibility concurrently.
      const [meta, items] = await run(() => db.batch([
        db.select({ ...projection, channelId: channelPlaylist.channelId }).from(channelPlaylist).where(visible).limit(1),
        db.select({ position: channelPlaylistItem.position, platformVideoId: channelPlaylistItem.platformVideoId,
          title: channelPlaylistItem.title, thumbnailUrl: channelPlaylistItem.thumbnailUrl, streamId: channelPlaylistItem.streamId })
          .from(channelPlaylistItem).innerJoin(channelPlaylist, eq(channelPlaylist.id, channelPlaylistItem.playlistId))
          .where(visible).orderBy(asc(channelPlaylistItem.position)).limit(ITEM_LIMIT + 1),
      ]));
      return meta[0] ? { ...meta[0], items } : null;
    },
  };
}
