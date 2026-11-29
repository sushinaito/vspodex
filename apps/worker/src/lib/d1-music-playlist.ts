import type { AnyD1Database } from 'drizzle-orm/d1';
import { encodeJsonb, POSTGRES_TEXT_PROFILE, withD1YouTubeCommit, prepareSongSearch } from '@tsukimi/db/d1';
import type { MusicPlaylistCandidate, MusicPlaylistStore } from './music-playlist-store';
import type { MusicRosterEntry } from './music-metadata';

type Binding = Pick<AnyD1Database, 'prepare' | 'batch'>;
const TIMEOUT_MS = 5000, COMMAND_BYTES = 1048576, READ_BYTES = 131072;
const MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const size = (value: string) => new TextEncoder().encode(value).length;
function wire(value: unknown): string {
  const json = encodeJsonb(value);
  if (size(json) > COMMAND_BYTES) throw new Error('Music playlist command byte bound exceeded');
  return json;
}
function receipt(value: unknown): { results: Record<string, unknown>[]; changes: number } {
  const v = value as { success?: unknown; results?: unknown; meta?: { changes?: unknown } };
  if (!v || v.success !== true || !Array.isArray(v.results) ||
      v.results.some(row => !row || typeof row !== 'object' || Array.isArray(row)) ||
      !Number.isSafeInteger(v.meta?.changes) || (v.meta?.changes as number) < 0) {
    throw new Error('Unknown music playlist acknowledgement; do not retry');
  }
  return { results: v.results as Record<string, unknown>[], changes: v.meta!.changes as number };
}
const folded = "CASE WHEN length(CAST(canonicalTitle AS BLOB))=length(canonicalTitle) THEN lower(canonicalTitle) ELSE (" +
  "WITH RECURSIVE chars(i,c) AS (SELECT 1,substr(canonicalTitle,1,1) UNION ALL SELECT i+1,substr(canonicalTitle,i+1,1) FROM chars WHERE i<length(canonicalTitle)) " +
  "SELECT group_concat(mapped,'') FROM(SELECT coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=unicode(c)),c) mapped FROM chars ORDER BY i)) END";
const validDate = (v: unknown): v is Date | null => v === null || (v instanceof Date && Number.isFinite(v.valueOf()) && /^\d{4}-/.test(v.toISOString()) && !v.toISOString().startsWith('0000'));
const storedDate = (v: unknown): Date | null => {
  if (v === null) return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v)) throw new Error('Invalid music playlist timestamp receipt');
  const date = new Date(v);
  if (!validDate(date)) throw new Error('Invalid music playlist timestamp receipt');
  return date;
};
const stamp = (v: Date | null) => v?.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z') ?? null;

/** Inert native dependency. The existing root supplies its shared quota runtime;
 * this factory never selects a provider, creates a scheduler or opens PostgreSQL.
 */
export function createD1MusicPlaylistStore(
  binding: Binding,
  options: { textProfile: string; quotaSnapshot: MusicPlaylistStore['quotaSnapshot'] },
): MusicPlaylistStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('A native D1 binding is required');
  if (options.textProfile !== POSTGRES_TEXT_PROFILE.id) throw new Error('Unverified music playlist text profile');
  if (typeof options.quotaSnapshot !== 'function') throw new Error('A native shared quota snapshot is required');
  const check = (signal: AbortSignal, expires: number) => {
    signal.throwIfAborted();
    if (Date.now() >= expires) throw new Error('Expired music playlist deadline');
  };
  const read = async (sql: string, fields: string[], params: unknown[], cap: number, signal: AbortSignal, expires = Date.now() + TIMEOUT_MS, profile = false) => {
    check(signal, expires);
    const projection = fields.map(name => "'" + name + "'," + name).join(',');
    const query = "WITH payload AS MATERIALIZED(SELECT json_group_array(json_object(" + projection + ")) wire FROM(" + sql +
      ")) SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=131072 THEN wire END wire FROM payload" +
      (profile ? " WHERE EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?)" : '');
    const out = receipt(await withD1YouTubeCommit(expires - Date.now(), () =>
      binding.prepare(query).bind(...params, ...(profile ? [options.textProfile] : [])).all(), signal));
    const row = out.results[0];
    if (out.results.length !== 1 || typeof row?.wire !== 'string' || row.bytes !== size(row.wire) || (row.bytes as number) > READ_BYTES) throw new Error('Music playlist read byte bound/receipt failed');
    const result: unknown = JSON.parse(row.wire);
    if (!Array.isArray(result) || result.length > cap || result.some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw new Error('Music playlist read row bound/receipt failed');
    return result as Record<string, unknown>[];
  };
  return {
    storage: 'd1',
    quotaSnapshot: options.quotaSnapshot,
    async candidates(videoIds, signal) {
      signal.throwIfAborted();
      if (!Array.isArray(videoIds) || videoIds.length > 200 || videoIds.some(v => typeof v !== 'string' || !v)) throw new Error('Invalid music playlist video bound');
      if (!videoIds.length) return [];
      const rows = await read("SELECT s.id streamId,s.channel_id channelId,s.platform_video_id platformVideoId,s.title,s.thumbnail_url thumbnailUrl,s.actual_start_at startAt,s.actual_end_at endAt " +
        "FROM public__stream s JOIN public__channel c ON c.id=s.channel_id LEFT JOIN public__performance p ON p.platform=s.platform AND p.platform_video_id=s.platform_video_id " +
        "WHERE s.platform='youtube' AND s.platform_video_id IN(SELECT value FROM json_each(?)) AND s.status='ended' AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND p.id IS NULL ORDER BY s.id LIMIT 201",
      ['streamId','channelId','platformVideoId','title','thumbnailUrl','startAt','endAt'], [wire(videoIds)], 200, signal);
      const seen = new Set<string>();
      return rows.map(row => {
        if (typeof row.streamId !== 'string' || !UUID.test(row.streamId) || typeof row.channelId !== 'string' || !UUID.test(row.channelId) ||
            typeof row.platformVideoId !== 'string' || !videoIds.includes(row.platformVideoId) || seen.has(row.platformVideoId) ||
            typeof row.title !== 'string' || (row.thumbnailUrl !== null && typeof row.thumbnailUrl !== 'string')) throw new Error('Invalid music playlist candidate receipt');
        seen.add(row.platformVideoId);
        return { ...row, startAt: storedDate(row.startAt), endAt: storedDate(row.endAt) } as unknown as MusicPlaylistCandidate;
      });
    },
    async roster(signal) {
      const rows = await read("SELECT id,display_name displayName,aliases FROM public__channel WHERE is_active=1 AND review_status='approved' ORDER BY id LIMIT 1001", ['id','displayName','aliases'], [], 1000, signal);
      return rows.map(row => {
        const aliases: unknown = typeof row.aliases === 'string' ? JSON.parse(row.aliases) : row.aliases;
        if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.displayName !== 'string' ||
            (aliases !== null && (!Array.isArray(aliases) || aliases.some(v => typeof v !== 'string')))) throw new Error('Invalid music roster receipt');
        return { id: row.id, displayName: row.displayName, aliases } as MusicRosterEntry;
      });
    },
    async commit(metadata, signal) {
      signal.throwIfAborted();
      if (!Array.isArray(metadata) || metadata.length > 200) throw new Error('Music playlist metadata row bound');
      if (!metadata.length) return { inserted: 0, songsCreated: 0, performerLinksCreated: 0 };
      const videos = new Set<string>();
      for (const m of metadata) {
        const c = m?.candidate;
        if (!c || !UUID.test(c.streamId) || !UUID.test(c.channelId) || typeof c.platformVideoId !== 'string' || !c.platformVideoId || videos.has(c.platformVideoId) ||
            typeof c.title !== 'string' || (c.thumbnailUrl !== null && typeof c.thumbnailUrl !== 'string') || !validDate(c.startAt) || !validDate(c.endAt) ||
            typeof m.canonicalTitle !== 'string' || m.canonicalTitle.length > 200 || !['cover_video','mv','original','studio_release'].includes(m.performanceType) ||
            !['cover','original'].includes(m.songType) || !Array.isArray(m.performerIds) || m.performerIds.length > 1000 ||
            !m.performerIds.includes(c.channelId) || new Set(m.performerIds).size !== m.performerIds.length || m.performerIds.some(v => typeof v !== 'string' || !UUID.test(v))) {
          throw new Error('Invalid music playlist metadata');
        }
        videos.add(c.platformVideoId);
      }
      wire(metadata); // Check caller bytes/Unicode before any discovery request.
      const expires = Date.now() + TIMEOUT_MS;
      const uniqueSongs = new Map(metadata.map(m => [m.canonicalTitle.toLocaleLowerCase('en'), m]));
      const existing = await read("WITH titles AS(SELECT id,canonical_title canonicalTitle FROM public__song) SELECT id,canonicalTitle FROM titles WHERE " +
        folded + " IN(SELECT value FROM json_each(?)) ORDER BY id LIMIT 1001",
      ['id','canonicalTitle'], [wire([...uniqueSongs.keys()])], 1000, signal, expires, true);
      const songIds = new Map<string, string>();
      for (const row of existing) {
        if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.canonicalTitle !== 'string') throw new Error('Invalid existing music song receipt');
        // Deliberately retain the source's JS map after PostgreSQL-style SQL filtering.
        songIds.set(row.canonicalTitle.toLocaleLowerCase('en'), row.id);
      }
      const songs = [...uniqueSongs.entries()].filter(([key]) => !songIds.has(key)).map(([key, item]) => {
        const id = crypto.randomUUID(); songIds.set(key, id);
        return { id, canonicalTitle: item.canonicalTitle, songType: item.songType, isVspoOriginal: item.songType === 'original' };
      });
      const performances = metadata.map(m => {
        const c = m.candidate, duration = c.startAt && c.endAt ? Math.max(0, Math.floor((c.endAt.getTime() - c.startAt.getTime()) / 1000)) : null;
        if (duration !== null && (!Number.isSafeInteger(duration) || duration > 2147483647)) throw new Error('Invalid music duration');
        return { id: crypto.randomUUID(), songId: songIds.get(m.canonicalTitle.toLocaleLowerCase('en'))!, channelId: c.channelId, platformVideoId: c.platformVideoId,
          performanceType: m.performanceType, title: c.title, releasedAt: stamp(c.startAt), duration, thumbnailUrl: c.thumbnailUrl, streamId: c.streamId, performerIds: m.performerIds };
      });
      const songWire = wire(songs), performanceWire = wire(performances);
      const searchPlan=prepareSongSearch(songs.map(song=>({id:song.id,title:song.canonicalTitle})));
      // The performance plan is bound to two statements in the same request.
      if (size(songWire) + 2 * size(performanceWire) + searchPlan.requestBytes + 16384 > COMMAND_BYTES) throw new Error('Music playlist command byte bound exceeded');
      check(signal, expires);
      const result = await withD1YouTubeCommit(expires - Date.now(), () => binding.batch([
        binding.prepare("INSERT INTO app_playlist_reconcile_guard(id,started_ms,expires_ms)SELECT 1," + MS + ",min(?," + MS + "+5000)").bind(expires),
        binding.prepare("INSERT INTO public__song(id,canonical_title,original_artist,song_type,is_vspo_original) SELECT json_extract(value,'$.id'),json_extract(value,'$.canonicalTitle'),NULL,json_extract(value,'$.songType'),json_extract(value,'$.isVspoOriginal') FROM json_each(?) RETURNING id").bind(songWire),
        binding.prepare("INSERT INTO public__performance(id,song_id,primary_channel_id,platform,platform_video_id,performance_type,title_raw,released_at,duration_seconds,thumbnail_url,is_archived_stream,source_stream_id,is_active,review_status,classifier_score,classifier_reason) " +
          "SELECT json_extract(value,'$.id'),json_extract(value,'$.songId'),json_extract(value,'$.channelId'),'youtube',json_extract(value,'$.platformVideoId'),json_extract(value,'$.performanceType'),json_extract(value,'$.title'),json_extract(value,'$.releasedAt'),json_extract(value,'$.duration'),json_extract(value,'$.thumbnailUrl'),1,json_extract(value,'$.streamId'),1,'approved',NULL,'playlist-backfill' FROM json_each(?) WHERE 1 " +
          "ON CONFLICT(platform,platform_video_id) DO NOTHING RETURNING id,platform_video_id").bind(performanceWire),
        binding.prepare("INSERT INTO public__performance_performer(performance_id,channel_id,role) SELECT p.id,person.value,'vocalist' FROM json_each(?) planned JOIN public__performance p ON p.id=json_extract(planned.value,'$.id') JOIN json_each(planned.value,'$.performerIds') person WHERE 1 ON CONFLICT DO NOTHING").bind(performanceWire),
        ...searchPlan.statements.map(s=>binding.prepare(s.sql).bind(...s.params)),
        binding.prepare('DELETE FROM app_playlist_reconcile_guard WHERE id=1'),
      ]), signal);
      if (!Array.isArray(result) || result.length !== 9) throw new Error('Unknown music commit acknowledgement; do not retry');
      const ack = result.map(receipt), remainingSongs = new Set<string>(songs.map(s => s.id)), remainingPerformances = new Map<string, (typeof performances)[number]>(performances.map(p => [p.id, p]));
      if (ack[0]!.changes !== 1 || ack[8]!.changes !== 1 || ack[1]!.changes !== 2*songs.length || ack[1]!.results.length !== songs.length ||
          ack[1]!.results.some(row => typeof row.id !== 'string' || !remainingSongs.delete(row.id)) || remainingSongs.size ||
          ack[2]!.changes > metadata.length || ack[2]!.results.length !== ack[2]!.changes) throw new Error('Unknown music commit acknowledgement; do not retry');
      // Song INSERT creates one dirty document; the four auxiliary statements
      // run before the same transaction's final expiry guard.
      if(ack[4]!.changes!==0||ack[5]!.changes!==searchPlan.tokenCount||ack[6]!.changes!==songs.length||ack[7]!.changes!==0||ack[7]!.results.length!==1||ack[7]!.results[0]?.verified!==1)throw new Error('Unknown music song-index acknowledgement; do not retry');
      let expectedLinks = 0;
      for (const row of ack[2]!.results) {
        const planned = typeof row.id === 'string' ? remainingPerformances.get(row.id) : undefined;
        if (!planned || row.platform_video_id !== planned.platformVideoId) throw new Error('Unknown music performance acknowledgement; do not retry');
        remainingPerformances.delete(planned.id); expectedLinks += planned.performerIds.length;
      }
      if (ack[3]!.changes !== expectedLinks) throw new Error('Unknown music performer acknowledgement; do not retry');
      return { inserted: ack[2]!.changes, songsCreated: songs.length, performerLinksCreated: ack[3]!.changes };
    },
  };
}
