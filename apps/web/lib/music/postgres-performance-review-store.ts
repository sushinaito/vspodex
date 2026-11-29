import {getDb, performance, song, channel, eq, and, inArray, desc, sql, type DB} from '@tsukimi/db';
import {titleHint,artistHint} from './title-hints';
import {isUndefinedTableError as isUndefinedTable} from '@/lib/db/undefined-table';
import type {PerformanceApproval,PendingPerformanceRow,ReasonCount,SongSuggestion} from './performance-review-store';
const PAGE_SIZE=50;
export function createPostgresPerformanceReviewStore(db:DB=getDb()) {
async function countPendingPerformances(): Promise<number> {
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

async function reasonBreakdown(): Promise<ReasonCount[]> {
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

async function listPendingPerformances(opts: {
  page: number;
  reasonFilter: string | null;
}): Promise<{ rows: PendingPerformanceRow[]; pageSize: number }> {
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
async function searchSongs(q: string, limit = 10): Promise<SongSuggestion[]> {
  const trimmed = q.trim();
  if (!trimmed) return [];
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

return {async approve(input:PerformanceApproval,now:Date) {
    return db.transaction(async (tx) => {
      let resolvedSongId: string;

      if (input.kind === 'use-song') {
        const exists = await tx
          .select({ id: song.id })
          .from(song)
          .where(eq(song.id, input.songId))
          .limit(1);
        if (!exists[0]) throw new Error('Song not found.');
        resolvedSongId = input.songId;
      } else {
        const inserted = await tx
          .insert(song)
          .values({
            canonicalTitle: input.song.canonicalTitle,
            originalArtist: input.song.originalArtist,
            songType: input.song.songType,
            releaseYear: input.song.releaseYear,
            isVspoOriginal: input.song.isVspoOriginal,
          })
          .returning({ id: song.id });
        resolvedSongId = inserted[0]!.id;
      }

      const updated = await tx
        .update(performance)
        .set({
          songId: resolvedSongId,
          reviewStatus: 'approved',
          updatedAt: now,
        })
        .where(eq(performance.id, input.performanceId))
        .returning({ id: performance.id });

      if (!updated[0]) throw new Error('Performance not found.');
      return resolvedSongId;
    });
},
async reject(performanceId:string,now:Date) {
  return db
    .update(performance)
    .set({
      reviewStatus: 'rejected',
      isActive: false,
      updatedAt: now,
    })
    .where(eq(performance.id, performanceId))
    .returning({ id: performance.id });
},
async bulkApprove(performanceIds:string[],now:Date) {
    return db.transaction(async (tx) => {
      // Pending rows in the requested set. Anything already approved or
      // rejected is silently dropped — the UI may have been stale.
      const rows = await tx
        .select({
          id: performance.id,
          titleRaw: performance.titleRaw,
          performanceType: performance.performanceType,
        })
        .from(performance)
        .where(inArray(performance.id, performanceIds));

      const pending = rows.filter((r) => r.titleRaw);
      if (pending.length === 0) {
        return { songsCreated: 0, performancesApproved: 0 };
      }

      let songsCreated = 0;
      let performancesApproved = 0;

      for (const row of pending) {
        const canonicalTitle = titleHint(row.titleRaw) || row.titleRaw.slice(0, 200);
        const originalArtistGuess = artistHint(row.titleRaw);
        const songType = row.performanceType === 'original' ? 'original' : 'cover';

        const inserted = await tx
          .insert(song)
          .values({
            canonicalTitle,
            originalArtist: originalArtistGuess || null,
            songType,
            isVspoOriginal: songType === 'original',
          })
          .returning({ id: song.id });
        const newSongId = inserted[0]!.id;
        songsCreated++;

        const updated = await tx
          .update(performance)
          .set({
            songId: newSongId,
            reviewStatus: 'approved',
            updatedAt: now,
          })
          .where(
            and(
              eq(performance.id, row.id),
              eq(performance.reviewStatus, 'pending'),
            ),
          )
          .returning({ id: performance.id });

        if (updated[0]) {
          performancesApproved++;
        } else {
          // Conflict: another caller already moved this row out of pending.
          // Roll back the song we created — easier than orphan cleanup.
          await tx.delete(song).where(eq(song.id, newSongId));
          songsCreated--;
        }
      }

      return { songsCreated, performancesApproved };
    });
},
async bulkReject(performanceIds:string[],now:Date) {
  return db
    .update(performance)
    .set({
      reviewStatus: 'rejected',
      isActive: false,
      updatedAt: now,
    })
    .where(
      and(
        inArray(performance.id, performanceIds),
        eq(performance.reviewStatus, 'pending'),
      ),
    )
    .returning({ id: performance.id });
},countPendingPerformances,reasonBreakdown,listPendingPerformances,searchSongs};
}
