import {
  getDb,
  performance,
  song,
  channel,
  eq,
  and,
  desc,
  sql,
  type Platform,
  type PerformanceType,
  type SongType,
} from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError as isUndefinedTable } from '@/lib/db/undefined-table';

export interface PendingPerformanceRow {
  id: string;
  platform: Platform;
  platformVideoId: string;
  performanceType: PerformanceType;
  titleRaw: string;
  thumbnailUrl: string | null;
  releasedAt: Date | null;
  durationSeconds: number | null;
  classifierScore: number | null;
  classifierReason: string | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
  };
}

interface ReasonCount {
  classifierReason: string;
  total: number;
}

export interface SongSuggestion {
  id: string;
  canonicalTitle: string;
  originalArtist: string | null;
  songType: SongType;
  isVspoOriginal: boolean;
}

const PAGE_SIZE = 50;

export async function countPendingPerformances(): Promise<number> {
  if (skipBuildTimeQuery()) return 0;
  const db = getDb();
  try {
    const rows = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(performance)
      .where(eq(performance.reviewStatus, 'pending'));
    return rows[0]?.n ?? 0;
  } catch (err) {
    if (isUndefinedTable(err)) return 0;
    throw err;
  }
}

export async function reasonBreakdown(): Promise<ReasonCount[]> {
  if (skipBuildTimeQuery()) return [];
  const db = getDb();
  try {
    const rows = await db
      .select({
        classifierReason: performance.classifierReason,
        total: sql<number>`count(*)::int`,
      })
      .from(performance)
      .where(eq(performance.reviewStatus, 'pending'))
      .groupBy(performance.classifierReason)
      .orderBy(desc(sql`count(*)`));
    return rows.map((r) => ({
      classifierReason: r.classifierReason ?? '(unknown)',
      total: r.total,
    }));
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}

export async function listPendingPerformances(opts: {
  page: number;
  reasonFilter: string | null;
}): Promise<{ rows: PendingPerformanceRow[]; pageSize: number }> {
  if (skipBuildTimeQuery()) {
    return { rows: [], pageSize: PAGE_SIZE };
  }
  const db = getDb();
  const offset = Math.max(0, (opts.page - 1) * PAGE_SIZE);

  const conditions = [eq(performance.reviewStatus, 'pending')];
  if (opts.reasonFilter) conditions.push(eq(performance.classifierReason, opts.reasonFilter));

  try {
    const rows = await db
      .select({
        id: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        performanceType: performance.performanceType,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        releasedAt: performance.releasedAt,
        durationSeconds: performance.durationSeconds,
        classifierScore: performance.classifierScore,
        classifierReason: performance.classifierReason,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
      })
      .from(performance)
      .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
      .where(and(...conditions))
      .orderBy(desc(performance.classifierScore), desc(performance.createdAt), desc(performance.id))
      .limit(PAGE_SIZE)
      .offset(offset);

    return {
      rows: rows.map((r) => ({
        id: r.id,
        platform: r.platform,
        platformVideoId: r.platformVideoId,
        performanceType: r.performanceType,
        titleRaw: r.titleRaw,
        thumbnailUrl: r.thumbnailUrl,
        releasedAt: r.releasedAt,
        durationSeconds: r.durationSeconds,
        classifierScore: r.classifierScore,
        classifierReason: r.classifierReason,
        channel: {
          id: r.channelId,
          slug: r.channelSlug,
          displayName: r.channelDisplayName,
        },
      })),
      pageSize: PAGE_SIZE,
    };
  } catch (err) {
    if (isUndefinedTable(err)) return { rows: [], pageSize: PAGE_SIZE };
    throw err;
  }
}

/**
 * Trigram-similarity song search. Used by the approval typeahead.
 * Falls back to ILIKE on short queries (< 3 chars) since trigram needs ≥3.
 */
export async function searchSongs(q: string, limit = 10): Promise<SongSuggestion[]> {
  const trimmed = q.trim();
  if (!trimmed) return [];
  const db = getDb();
  const isShort = trimmed.length < 3;

  try {
    const rows = isShort
      ? await db
          .select({
            id: song.id,
            canonicalTitle: song.canonicalTitle,
            originalArtist: song.originalArtist,
            songType: song.songType,
            isVspoOriginal: song.isVspoOriginal,
          })
          .from(song)
          .where(sql`${song.canonicalTitle} ILIKE ${'%' + trimmed + '%'}`)
          .orderBy(song.canonicalTitle)
          .limit(limit)
      : await db
          .select({
            id: song.id,
            canonicalTitle: song.canonicalTitle,
            originalArtist: song.originalArtist,
            songType: song.songType,
            isVspoOriginal: song.isVspoOriginal,
            sim: sql<number>`similarity(${song.canonicalTitle}, ${trimmed})`,
          })
          .from(song)
          .where(sql`${song.canonicalTitle} % ${trimmed}`)
          .orderBy(sql`similarity(${song.canonicalTitle}, ${trimmed}) DESC`)
          .limit(limit);

    return rows.map((r) => ({
      id: r.id,
      canonicalTitle: r.canonicalTitle,
      originalArtist: r.originalArtist,
      songType: r.songType,
      isVspoOriginal: r.isVspoOriginal,
    }));
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}
