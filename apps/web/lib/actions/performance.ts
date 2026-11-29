'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import { getPerformanceReviewStore } from '@/lib/music/performance-review-store';
import { getSession, isAdmin } from '@/lib/auth/session';
import { searchSongs, type SongSuggestion } from '@/lib/music/review-queries';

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

  const store = getPerformanceReviewStore();
  const now = new Date();

  try {
    const songId = await store.approve(parsed.data, now);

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

  const store = getPerformanceReviewStore();
  const updated = await store.reject(performanceId, new Date());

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

  const store = getPerformanceReviewStore();
  const now = new Date();

  try {
    const result = await store.bulkApprove(parsed.data, now);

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

  const store = getPerformanceReviewStore();
  const updated = await store.bulkReject(parsed.data, new Date());

  revalidatePath('/admin/music/review');
  return { ok: true, performancesRejected: updated.length };
}
