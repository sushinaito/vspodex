import type { AnyD1Database } from 'drizzle-orm/d1';
import { encodeJsonb, withD1YouTubeCommit } from '@tsukimi/db/d1';
import type { ChannelPlaylistStore, PlaylistTarget } from './channel-playlist-store';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const CLOCK = "(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMEOUT_MS = 5000, COMMAND_BYTES = 1048576, READ_BYTES = 131072;
const size = (value: string) => new TextEncoder().encode(value).length;
function wire(value: unknown): string {
  const json = encodeJsonb(value);
  if (size(json) > COMMAND_BYTES) throw new Error('Playlist command byte bound exceeded');
  return json;
}
function receipt(value: unknown): { results: Record<string, unknown>[]; changes: number } {
  const v = value as { success?: unknown; results?: unknown; meta?: { changes?: unknown } };
  if (!v || v.success !== true || !Array.isArray(v.results) ||
      v.results.some(row => !row || typeof row !== 'object' || Array.isArray(row)) ||
      !Number.isSafeInteger(v.meta?.changes) || (v.meta?.changes as number) < 0) throw new Error('Unknown playlist acknowledgement; do not retry');
  return { results: v.results as Record<string, unknown>[], changes: v.meta!.changes as number };
}

/** Explicit, inert native store; caller shares the daemon's one quota runtime.
 * No hidden PostgreSQL connection, HTTP configuration or scheduler is created.
 */
export function createD1ChannelPlaylistStore(binding: Binding, quotaSnapshot: ChannelPlaylistStore['quotaSnapshot']): ChannelPlaylistStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native D1 binding is required');
  if (typeof quotaSnapshot !== 'function') throw new Error('A native shared quota snapshot is required');
  const execute = async (sql: string, params: unknown[], signal: AbortSignal) =>
    receipt(await withD1YouTubeCommit(TIMEOUT_MS, () => binding.prepare(sql).bind(...params).all(), signal));
  const read = async (sql: string, fields: string[], params: unknown[], cap: number, signal: AbortSignal): Promise<Record<string, unknown>[]> => {
    const projection = fields.map(name => "'" + name + "'," + name).join(',');
    const out = await execute("WITH payload AS MATERIALIZED(SELECT json_group_array(json_object(" + projection + ")) wire FROM(" + sql + ")) SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=131072 THEN wire END wire FROM payload", params, signal);
    const row = out.results[0];
    if (out.results.length !== 1 || typeof row?.wire !== 'string' || row.bytes !== size(row.wire) || (row.bytes as number) > READ_BYTES) throw new Error('Playlist read byte bound/receipt failed');
    const result: unknown = JSON.parse(row.wire);
    if (!Array.isArray(result) || result.length > cap || result.some(v => !v || typeof v !== 'object')) throw new Error('Playlist read row bound');
    return result as Record<string, unknown>[];
  };
  return {
    storage: 'd1',
    quotaSnapshot,
    async targets(slug, signal) {
      if (slug !== null && typeof slug !== 'string') throw new Error('Invalid playlist channel selector');
      const rows = await read("SELECT l.channel_id channelId,l.platform_channel_id platformChannelId,c.slug,c.display_name displayName FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id WHERE l.platform='youtube' AND c.is_active=1 AND c.review_status='approved'" + (slug ? " AND c.slug=?" : '') + " ORDER BY l.id LIMIT 1001",
        ['channelId','platformChannelId','slug','displayName'], slug ? [slug] : [], 1000, signal);
      if (rows.some(r => typeof r.channelId !== 'string' || !UUID.test(r.channelId) || typeof r.platformChannelId !== 'string' || typeof r.slug !== 'string' || typeof r.displayName !== 'string')) throw new Error('Invalid playlist target receipt');
      return rows as unknown as PlaylistTarget[];
    },
    async metadata(channelId, playlist, signal) {
      signal.throwIfAborted();
      if (!UUID.test(channelId) || !playlist || typeof playlist.playlistId !== 'string' || !playlist.playlistId ||
          typeof playlist.title !== 'string' || [playlist.description, playlist.thumbnailUrl].some(v => v !== null && typeof v !== 'string') ||
          !Number.isInteger(playlist.itemCount) || playlist.itemCount < 0 || playlist.itemCount > 2147483647) throw new Error('Invalid playlist metadata');
      const json = wire(playlist);
      const out = await execute("INSERT INTO public__channel_playlist(channel_id,platform,platform_playlist_id,title,description,thumbnail_url,item_count,is_hidden,refreshed_at) SELECT ?,'youtube',json_extract(?2,'$.playlistId'),json_extract(?2,'$.title'),json_extract(?2,'$.description'),json_extract(?2,'$.thumbnailUrl'),json_extract(?2,'$.itemCount'),0," + CLOCK +
        " ON CONFLICT(platform,platform_playlist_id) DO UPDATE SET channel_id=excluded.channel_id,title=excluded.title,description=excluded.description,thumbnail_url=excluded.thumbnail_url,item_count=excluded.item_count,is_hidden=0,refreshed_at=excluded.refreshed_at", [channelId, json], signal);
      if (out.changes !== 1) throw new Error('Unknown playlist metadata acknowledgement');
    },
    async hideMissing(channelId, listedIds, signal) {
      if (!UUID.test(channelId) || listedIds.length > 1000 || listedIds.some(v => typeof v !== 'string' || !v)) throw new Error('Invalid playlist listing bound');
      return (await execute("UPDATE public__channel_playlist SET is_hidden=1 WHERE channel_id=? AND platform='youtube' AND is_hidden=0 AND platform_playlist_id NOT IN(SELECT value FROM json_each(?))", [channelId, wire(listedIds)], signal)).changes;
    },
    async hide(platformPlaylistId, signal) {
      if (typeof platformPlaylistId !== 'string' || !platformPlaylistId) throw new Error('Invalid playlist identity');
      const out = await execute("UPDATE public__channel_playlist SET is_hidden=1 WHERE platform='youtube' AND platform_playlist_id=?", [platformPlaylistId], signal);
      if (out.changes > 1) throw new Error('Unknown playlist retirement acknowledgement');
    },
    async findId(platformPlaylistId, signal) {
      const rows = await read("SELECT id FROM public__channel_playlist WHERE platform='youtube' AND platform_playlist_id=? LIMIT 1", ['id'], [platformPlaylistId], 1, signal);
      if (!rows.length) return null;
      const id = rows[0]?.id;
      if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid playlist ID receipt');
      return id;
    },
    async streams(videoIds, signal) {
      signal.throwIfAborted();
      if (videoIds.length > 200 || videoIds.some(v => typeof v !== 'string' || !v)) throw new Error('Invalid playlist video bound');
      if (!videoIds.length) return [];
      const rows = await read("SELECT id,platform_video_id vid FROM public__stream WHERE platform='youtube' AND platform_video_id IN(SELECT value FROM json_each(?))", ['id','vid'], [wire(videoIds)], 200, signal);
      if (rows.some(r => typeof r.id !== 'string' || !UUID.test(r.id) || typeof r.vid !== 'string')) throw new Error('Invalid playlist stream receipt');
      return rows as { id: string; vid: string }[];
    },
    async reconcile(playlistId, items, signal, deadlineMs) {
      signal.throwIfAborted();
      if (!UUID.test(playlistId) || !Array.isArray(items) || items.length > 200 ||
          new Set(items.map(r => r.position)).size !== items.length ||
          items.some(r => !r || r.playlistId !== playlistId || !Number.isInteger(r.position) || r.position < 0 || r.position > 2147483647 ||
            typeof r.platformVideoId !== 'string' || !r.platformVideoId ||
            [r.title,r.thumbnailUrl].some(v => v != null && typeof v !== 'string') ||
            (r.streamId != null && (typeof r.streamId !== 'string' || !UUID.test(r.streamId))))) throw new Error('Invalid authoritative playlist snapshot');
      const json = wire(items), expires = Math.min(Date.now() + TIMEOUT_MS, deadlineMs ?? Infinity);
      if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error('Expired playlist snapshot deadline');
      const raw = await withD1YouTubeCommit(TIMEOUT_MS, () => binding.batch([
        binding.prepare("INSERT INTO app_playlist_reconcile_guard(id,started_ms,expires_ms)SELECT 1," + MS + ",min(?," + MS + "+5000)").bind(expires),
        binding.prepare('SELECT id FROM public__channel_playlist WHERE id=?').bind(playlistId),
        binding.prepare("DELETE FROM public__channel_playlist_item WHERE playlist_id=? AND position NOT IN(SELECT json_extract(value,'$.position') FROM json_each(?))").bind(playlistId, json),
        binding.prepare("INSERT INTO public__channel_playlist_item(playlist_id,position,platform_video_id,title,thumbnail_url,stream_id) " +
          "SELECT ?,json_extract(value,'$.position'),json_extract(value,'$.platformVideoId'),json_extract(value,'$.title'),json_extract(value,'$.thumbnailUrl'),json_extract(value,'$.streamId') FROM json_each(?) WHERE EXISTS(SELECT 1 FROM public__channel_playlist WHERE id=?1) " +
          "ON CONFLICT(playlist_id,position) DO UPDATE SET platform_video_id=excluded.platform_video_id,title=excluded.title,thumbnail_url=excluded.thumbnail_url,stream_id=excluded.stream_id " +
          "WHERE public__channel_playlist_item.platform_video_id IS NOT excluded.platform_video_id OR public__channel_playlist_item.title IS NOT excluded.title OR public__channel_playlist_item.thumbnail_url IS NOT excluded.thumbnail_url OR public__channel_playlist_item.stream_id IS NOT excluded.stream_id RETURNING position").bind(playlistId, json),
        binding.prepare('DELETE FROM app_playlist_reconcile_guard WHERE id=1'),
      ]), signal);
      if (!Array.isArray(raw) || raw.length !== 5) throw new Error('Unknown playlist reconciliation acknowledgement; do not retry');
      const result = raw.map(receipt), parent = result[1]!, removed = result[2]!.changes, changed = result[3]!.changes;
      if (result[0]!.changes !== 1 || result[4]!.changes !== 1 || parent.results.length > 1 || changed > items.length ||
          result[3]!.results.length !== changed || result[3]!.results.some(row => !items.some(item => item.position === row.position))) throw new Error('Unknown playlist reconciliation acknowledgement; do not retry');
      if (parent.results.length !== 1 || parent.results[0]?.id !== playlistId) throw new Error('Playlist disappeared before reconciliation');
      return { changed, removed };
    },
  };
}
