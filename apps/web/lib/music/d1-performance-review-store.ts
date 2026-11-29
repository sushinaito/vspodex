import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  createD1Db, performance, song, channel, eq, and, desc, sql,
  withD1YouTubeCommit, postgresIlikeGlob, prepareSongSearch, validateSongSearchOptions, readSongSearch, type SongSearchOptions, SONG_SEARCH_COMMAND_BYTES,
} from '@tsukimi/db/d1';
import { currentQueryAbortSignal } from '@tsukimi/db';
import { titleHint, artistHint } from './title-hints';
import type { PerformanceReviewStore, PerformanceApproval } from './performance-review-store';

const utf8 = new TextEncoder();
function identity(value: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) throw Error('Invalid performance identity');
  return value.toLowerCase();
}
function text(value: string) {
  if (typeof value !== 'string' || value.includes('\0')) throw Error('Invalid performance text');
  return new TextDecoder().decode(utf8.encode(value));
}
function bound(value: unknown, max = 65536) {
  if (utf8.encode(JSON.stringify(value)).byteLength > max) throw Error('Performance input byte bound exceeded');
}
function ids(values: string[]) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 50) throw Error('Invalid performance batch size');
  return [...new Set(values.map(identity))];
}
function stamp(now: Date) {
  if (!(now instanceof Date) || !Number.isFinite(now.valueOf())) throw Error('Invalid moderation timestamp');
  return now.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}
function int4(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2147483647) throw Error('Invalid review count');
  return value;
}

/** Inert native dependency. Caller authorization and invalidations stay intact.
 * Song index maintenance shares each atomic write; search uses a verified
 * profile, indexed postings and a fail-closed freshness/usage gate.
 */
export function createD1PerformanceReviewStore(
  binding: Pick<AnyD1Database, 'prepare' | 'batch'>,
  options: SongSearchOptions,
): PerformanceReviewStore {
  createD1Db(binding as AnyD1Database);
  validateSongSearchOptions(options);
  const statement = (query: string, values: (string | number | null)[] = []) => binding.prepare(query).bind(...values);
  const run = <T>(work: () => Promise<T>) => withD1YouTubeCommit(5000, work, currentQueryAbortSignal());
  async function batch(statements: Parameters<typeof binding.batch>[0], caps: number[], readOnly = false, maxBytes = 131072) {
    const rows = await binding.batch(statements);
    if (!Array.isArray(rows) || rows.length !== caps.length || utf8.encode(JSON.stringify(rows)).byteLength > maxBytes || rows.some((r, i) =>
      r?.success !== true || !Array.isArray(r.results) || r.results.length > caps[i]! ||
      !Number.isSafeInteger(r.meta?.rows_read) || r.meta.rows_read < 0 ||
      !Number.isSafeInteger(r.meta?.rows_written) || r.meta.rows_written < 0 || (readOnly && r.meta.rows_written !== 0))) {
      throw Error('Invalid or over-bound performance review receipt; do not retry');
    }
    return rows;
  }
  const client = (caps: number[], maxBytes = 4194304) => createD1Db({ prepare: binding.prepare.bind(binding), batch: ss => batch(ss, caps, true, maxBytes) } as AnyD1Database);
  return {
    async approve(input: PerformanceApproval, now: Date) {
      bound(input);
      const performanceId = identity(input.performanceId), at = stamp(now);
      if (input.kind === 'use-song') {
        const songId = identity(input.songId);
        const rows = await run(() => batch([
          statement('SELECT id FROM public__song WHERE id=?', [songId]),
          statement("UPDATE public__performance SET song_id=?,review_status='approved',updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM public__song WHERE id=?) RETURNING id", [songId, at, performanceId, songId]),
        ], [1, 1]));
        if (!rows[0]!.results.length) throw Error('Song not found.');
        if (!rows[1]!.results.length) throw Error('Performance not found.');
        // The source action returns the supplied spelling, while UUID lookup
        // itself is case-insensitive. Keep that response contract too.
        return input.songId;
      }
      const songId = crypto.randomUUID(), value = input.song;
      if (!['cover', 'original', 'group_release'].includes(value.songType) || typeof value.isVspoOriginal !== 'boolean' || value.releaseYear !== null && (!Number.isInteger(value.releaseYear) || value.releaseYear < 1900 || value.releaseYear > 2100)) throw Error('Invalid approval song');
      const searchPlan = prepareSongSearch([{id:songId,title:text(value.canonicalTitle)}]);
      if(searchPlan.requestBytes+2*utf8.encode(JSON.stringify(input)).length+16384>SONG_SEARCH_COMMAND_BYTES)throw Error('Moderation song-index command byte bound');
      const rows = await run(() => batch([
        statement('INSERT INTO public__song(id,canonical_title,original_artist,song_type,release_year,is_vspo_original) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM public__performance WHERE id=?)', [songId, text(value.canonicalTitle), value.originalArtist === null ? null : text(value.originalArtist), value.songType, value.releaseYear, Number(value.isVspoOriginal), performanceId]),
        statement("UPDATE public__performance SET song_id=?,review_status='approved',updated_at=? WHERE id=? RETURNING id", [songId, at, performanceId]),
        ...searchPlan.statements.map(s=>statement(s.sql,s.params)),
      ], [0, 1,0,0,0,1]));
      if (!rows[1]!.results.length) throw Error('Performance not found.');
      return songId;
    },
    async reject(performanceId: string, now: Date) {
      const rows = await run(() => batch([statement("UPDATE public__performance SET review_status='rejected',is_active=0,updated_at=? WHERE id=? RETURNING id", [stamp(now), identity(performanceId)])], [1]));
      return rows[0]!.results as { id: string }[];
    },
    async bulkApprove(performanceIds: string[], now: Date) {
      const requested = ids(performanceIds), at = stamp(now);
      // Derivation requires the existing JS title/artist rules. Read only the
      // finite requested IDs; the atomic batch then gates every row on pending.
      const candidates = await run(() => batch([statement("SELECT id,title_raw,performance_type FROM public__performance WHERE id IN(SELECT value FROM json_each(?)) AND review_status='pending' AND title_raw<>'' LIMIT 50", [JSON.stringify(requested)])], [50], true, 1048576));
      const statements: Parameters<typeof binding.batch>[0] = [];
      const searchEntries:{id:string;title:string}[]=[];
      for (const candidate of candidates[0]!.results) {
        const row = candidate as { id: string; title_raw: string; performance_type: string };
        const performanceId = identity(row.id), raw = text(row.title_raw);
        if (!requested.includes(performanceId) || !raw) throw Error('Invalid moderation candidate receipt');
        const songId = crypto.randomUUID(), kind = row.performance_type === 'original' ? 'original' : 'cover';
        // Hint slicing can split an astral scalar; match PostgreSQL's UTF-8
        // parameter transport before deriving tokens from the stored title.
        const canonicalTitle = text(titleHint(raw) || raw.slice(0,200));
        searchEntries.push({id:songId,title:canonicalTitle});
        statements.push(
          statement("INSERT INTO public__song(id,canonical_title,original_artist,song_type,is_vspo_original) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM public__performance WHERE id=? AND review_status='pending')", [songId, canonicalTitle, artistHint(raw) || null, kind, Number(kind === 'original'), performanceId]),
          statement("UPDATE public__performance SET song_id=?,review_status='approved',updated_at=? WHERE id=? AND review_status='pending' AND EXISTS(SELECT 1 FROM public__song WHERE id=?) RETURNING id", [songId, at, performanceId, songId]),
        );
      }
      if (!statements.length) return { songsCreated: 0, performancesApproved: 0 };
      const caps=statements.map((_,i)=>i%2),sourceStatements=statements.length;
      const searchPlan=prepareSongSearch(searchEntries);
      if(searchPlan.requestBytes+2*utf8.encode(JSON.stringify(searchEntries)).length+16384>SONG_SEARCH_COMMAND_BYTES)throw Error('Moderation song-index command byte bound');
      const rows = await run(() => batch([...statements,...searchPlan.statements.map(s=>statement(s.sql,s.params))], [...caps,0,0,0,1]));
      const total = rows.slice(0,sourceStatements).reduce((n, row, i) => n + (i % 2 ? row.results.length : 0), 0);
      return { songsCreated: total, performancesApproved: total };
    },
    async bulkReject(performanceIds: string[], now: Date) {
      const requested = ids(performanceIds);
      const rows = await run(() => batch([statement("UPDATE public__performance SET review_status='rejected',is_active=0,updated_at=? WHERE id IN(SELECT value FROM json_each(?)) AND review_status='pending' RETURNING id", [stamp(now), JSON.stringify(requested)])], [50]));
      return rows[0]!.results as { id: string }[];
    },
    async countPendingPerformances() {
      const db = client([1], 131072);
      const [rows] = await run(() => db.batch([db.select({ n: sql<number>`count(*)`.mapWith(int4) }).from(performance).where(eq(performance.reviewStatus, 'pending'))]));
      return rows[0]?.n ?? 0;
    },
    async reasonBreakdown() {
      const db = client([1000], 1048576);
      const [rows] = await run(() => db.batch([db.select({ classifierReason: performance.classifierReason, total: sql<number>`count(*)`.mapWith(int4) }).from(performance).where(eq(performance.reviewStatus, 'pending')).groupBy(performance.classifierReason).orderBy(desc(sql`count(*)`)).limit(1001)]));
      return rows.map(row => ({ classifierReason: row.classifierReason ?? '(unknown)', total: row.total }));
    },
    async listPendingPerformances(opts: { page: number; reasonFilter: string | null }) {
      const offset = Math.max(0, (opts.page - 1) * 50);
      if (!Number.isSafeInteger(offset)) throw Error('Invalid review page');
      bound(opts);
      const conditions = [eq(performance.reviewStatus, 'pending')];
      if (opts.reasonFilter) conditions.push(eq(performance.classifierReason, text(opts.reasonFilter)));
      const db = client([50]);
      const [rows] = await run(() => db.batch([db.select({
        id: performance.id, platform: performance.platform, platformVideoId: performance.platformVideoId,
        performanceType: performance.performanceType, titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl, releasedAt: performance.releasedAt,
        durationSeconds: performance.durationSeconds, classifierScore: performance.classifierScore,
        classifierReason: performance.classifierReason, channelId: sql<string>`${channel.id}`.as('joined_channel_id'),
        channelSlug: channel.slug, channelDisplayName: channel.displayName,
      }).from(performance).innerJoin(channel, eq(channel.id, performance.primaryChannelId)).where(and(...conditions))
        .orderBy(sql`${performance.classifierScore} DESC NULLS FIRST`, desc(performance.createdAt), desc(performance.id)).limit(50).offset(offset)]));
      return { rows: rows.map(({ channelId, channelSlug, channelDisplayName, ...row }) => ({ ...row, channel: { id: channelId, slug: channelSlug, displayName: channelDisplayName } })), pageSize: 50 };
    },
    async searchSongs(q: string, limit = 10) {
      const trimmed = q.trim();
      if (!trimmed) return [];
      if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw Error('Invalid suggestion limit');
      if (trimmed.length >= 3) return run(() => readSongSearch(binding,trimmed,limit,options));
      bound(trimmed);
      const glob = postgresIlikeGlob('%' + trimmed + '%'), db = client([50], 131072);
      const [rows] = await run(() => db.batch([db.select({ id: song.id, canonicalTitle: song.canonicalTitle, originalArtist: song.originalArtist, songType: song.songType, isVspoOriginal: song.isVspoOriginal }).from(song).where(sql`${song.canonicalTitle} GLOB ${glob}`).orderBy(song.canonicalTitle).limit(limit)]));
      return rows;
    },
  };
}
