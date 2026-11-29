'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import { getDb, performance, song, eq, and, inArray } from '@tsukimi/db';
import { getSession, isAdmin } from '@/lib/auth/session';
import { searchSongs, type SongSuggestion } from '@/lib/music/review-queries';
import { titleHint, artistHint } from '@/lib/music/title-hints';

type ApproveResult = { ok: true; songId: string } | { ok: false; error: string };
type RejectResult = { ok: true } | { ok: false; error: string };

const SongTypeEnum = z.enum(['cover', 'original', 'group_release']);

const NewSongSchema = z.object({
  canonicalTitle: z.string().min(1).max(200),
  originalArtist: z.string().max(200).nullable(),
  songType: SongTypeEnum,
  releaseYear: z.number().int().min(1900).max(2100).nullable(),
  isVspoOriginal: z.boolean().default(false),
});

const ApproveInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('use-song'),
    performanceId: z.string().uuid(),
    songId: z.string().uuid(),
  }),
  z.object({
    kind: z.literal('create-song'),
    performanceId: z.string().uuid(),
    song: NewSongSchema,
  }),
]);

export async function approvePerformanceAction(input: unknown): Promise<ApproveResult> {
  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };

  const parsed = ApproveInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Invalid input.' };

  const db = getDb();
  const now = new Date();

  try {
    const songId = await db.transaction(async (tx) => {
      let resolvedSongId: string;

      if (parsed.data.kind === 'use-song') {
        const exists = await tx
          .select({ id: song.id })
          .from(song)
          .where(eq(song.id, parsed.data.songId))
          .limit(1);
        if (!exists[0]) throw new Error('Song not found.');
        resolvedSongId = parsed.data.songId;
      } else {
        const inserted = await tx
          .insert(song)
          .values({
            canonicalTitle: parsed.data.song.canonicalTitle,
            originalArtist: parsed.data.song.originalArtist,
            songType: parsed.data.song.songType,
            releaseYear: parsed.data.song.releaseYear,
            isVspoOriginal: parsed.data.song.isVspoOriginal,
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
        .where(eq(performance.id, parsed.data.performanceId))
        .returning({ id: performance.id });

      if (!updated[0]) throw new Error('Performance not found.');
      return resolvedSongId;
    });

    revalidatePath('/admin/music/review');
    return { ok: true, songId };
  } catch (err) {
    if (err instanceof Error && err.message === 'Song not found.') {
      return { ok: false, error: err.message };
    }
    if (err instanceof Error && err.message === 'Performance not found.') {
      return { ok: false, error: err.message };
    }
    throw err;
  }
}

export async function rejectPerformanceAction(performanceId: string): Promise<RejectResult> {
  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };
  if (!z.string().uuid().safeParse(performanceId).success) {
    return { ok: false, error: 'Invalid performance id.' };
  }

  const db = getDb();
  const updated = await db
    .update(performance)
    .set({
      reviewStatus: 'rejected',
      isActive: false,
      updatedAt: new Date(),
    })
    .where(eq(performance.id, performanceId))
    .returning({ id: performance.id });

  if (!updated[0]) return { ok: false, error: 'Performance not found.' };

  revalidatePath('/admin/music/review');
  return { ok: true };
}

/**
 * Trigram song search exposed as a server action so the typeahead can call
 * it from the client without a separate API route.
 */
export async function searchSongsAction(q: string): Promise<SongSuggestion[]> {
  const session = await getSession();
  if (!isAdmin(session)) return [];
  return searchSongs(q, 10);
}

const MAX_BULK = 50;
const PerformanceIdsSchema = z
  .array(z.string().uuid())
  .min(1)
  .max(MAX_BULK);

type BulkApproveResult =
  | { ok: true; songsCreated: number; performancesApproved: number }
  | { ok: false; error: string };

type BulkRejectResult =
  | { ok: true; performancesRejected: number }
  | { ok: false; error: string };

/**
 * Bulk-approve a batch of pending performances. Each row gets a freshly
 * created `song` derived from `titleHint(titleRaw)` — no song dedup; if the
 * same composition shows up under multiple titles, admins merge later via
 * the song detail page (or a future merge tool).
 *
 * Performance type maps directly to song type:
 *   cover_video / studio_release  → 'cover'
 *   mv                            → 'cover'  (could be original; admin edits later)
 *   original                      → 'original'
 *
 * Capped at 50 rows per call to keep the transaction short.
 */
export async function bulkApproveAsCoversAction(
  performanceIds: string[],
): Promise<BulkApproveResult> {
  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };

  const parsed = PerformanceIdsSchema.safeParse(performanceIds);
  if (!parsed.success) {
    return { ok: false, error: `Invalid input (max ${MAX_BULK} IDs).` };
  }

  const db = getDb();
  const now = new Date();

  try {
    const result = await db.transaction(async (tx) => {
      // Pending rows in the requested set. Anything already approved or
      // rejected is silently dropped — the UI may have been stale.
      const rows = await tx
        .select({
          id: performance.id,
          titleRaw: performance.titleRaw,
          performanceType: performance.performanceType,
        })
        .from(performance)
        .where(inArray(performance.id, parsed.data));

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

    revalidatePath('/admin/music/review');
    revalidatePublicPath('/songs');
    return { ok: true, ...result };
  } catch (err) {
    throw err;
  }
}

export async function bulkRejectPerformancesAction(
  performanceIds: string[],
): Promise<BulkRejectResult> {
  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };

  const parsed = PerformanceIdsSchema.safeParse(performanceIds);
  if (!parsed.success) {
    return { ok: false, error: `Invalid input (max ${MAX_BULK} IDs).` };
  }

  const db = getDb();
  const updated = await db
    .update(performance)
    .set({
      reviewStatus: 'rejected',
      isActive: false,
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(performance.id, parsed.data),
        eq(performance.reviewStatus, 'pending'),
      ),
    )
    .returning({ id: performance.id });

  revalidatePath('/admin/music/review');
  return { ok: true, performancesRejected: updated.length };
}
