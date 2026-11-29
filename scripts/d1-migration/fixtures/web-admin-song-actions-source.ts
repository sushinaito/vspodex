'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import { getDb, song, songTag, performance, eq, inArray } from '@tsukimi/db';
import { getSession, isAdmin } from '@/lib/auth/session';
import { isUndefinedTableError } from '@/lib/db/undefined-table';
import type { ActionResult } from './kernel';

const SongTypeEnum = z.enum(['cover', 'original', 'group_release']);

const UpdateSongSchema = z.object({
  canonicalTitle: z.string().min(1).max(200),
  romanizedTitle: z.string().max(200).nullable(),
  originalArtist: z.string().max(200).nullable(),
  songType: SongTypeEnum,
  releaseYear: z.number().int().min(1900).max(2100).nullable(),
  language: z.string().max(32).nullable(),
  isVspoOriginal: z.boolean(),
  notes: z.string().max(2000).nullable(),
  tags: z.array(z.string().min(1).max(80)).max(50),
});

const MergeSongsSchema = z.object({
  fromSongId: z.string().uuid(),
  toSongId: z.string().uuid(),
});

export type UpdateSongResult = ActionResult;
export type MergeSongsResult =
  | { ok: true; toSongId: string; movedPerformances: number }
  | { ok: false; error: string };

export async function updateSongAction(
  songId: string,
  _prev: unknown,
  formData: FormData,
): Promise<UpdateSongResult> {
  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };
  if (!z.string().uuid().safeParse(songId).success) {
    return { ok: false, error: 'Invalid song id.' };
  }

  const parsed = UpdateSongSchema.safeParse({
    canonicalTitle: formData.get('canonicalTitle'),
    romanizedTitle: normalizeOptionalString(formData.get('romanizedTitle')),
    originalArtist: normalizeOptionalString(formData.get('originalArtist')),
    songType: formData.get('songType'),
    releaseYear: normalizeOptionalInt(formData.get('releaseYear')),
    language: normalizeOptionalString(formData.get('language')),
    isVspoOriginal: formData.get('isVspoOriginal') === 'on',
    notes: normalizeOptionalString(formData.get('notes')),
    tags: parseTags(formData.get('tags')),
  });
  if (!parsed.success) return { ok: false, error: 'Invalid song input.' };

  const db = getDb();
  const now = new Date();
  try {
    const updated = await db.transaction(async (tx) => {
      const rows = await tx
        .update(song)
        .set({
          canonicalTitle: parsed.data.canonicalTitle,
          romanizedTitle: parsed.data.romanizedTitle,
          originalArtist: parsed.data.isVspoOriginal ? null : parsed.data.originalArtist,
          songType: parsed.data.songType,
          releaseYear: parsed.data.releaseYear,
          language: parsed.data.language,
          isVspoOriginal: parsed.data.isVspoOriginal,
          notes: parsed.data.notes,
          updatedAt: now,
        })
        .where(eq(song.id, songId))
        .returning({ id: song.id });

      if (!rows[0]) return false;

      await tx.delete(songTag).where(eq(songTag.songId, songId));
      if (parsed.data.tags.length > 0) {
        await tx.insert(songTag).values(
          parsed.data.tags.map((tag) => ({
            songId,
            tag,
          })),
        );
      }
      return true;
    });

    if (!updated) return { ok: false, error: 'Song not found.' };
  } catch (err) {
    if (isUndefinedTableError(err)) {
      return { ok: false, error: 'Music catalog is not migrated yet.' };
    }
    throw err;
  }

  revalidatePath(`/admin/songs/${songId}`);
  revalidatePublicPath('/songs/[id]');
  revalidatePublicPath('/songs');
  return { ok: true };
}

export async function mergeSongsAction(
  fromSongId: string,
  toSongId: string,
  _prev: unknown,
  _formData: FormData,
): Promise<MergeSongsResult> {
  void _prev;
  void _formData;

  const session = await getSession();
  if (!isAdmin(session)) return { ok: false, error: 'Not authorized.' };

  const parsed = MergeSongsSchema.safeParse({ fromSongId, toSongId });
  if (!parsed.success) return { ok: false, error: 'Invalid song ids.' };
  if (parsed.data.fromSongId === parsed.data.toSongId) {
    return { ok: false, error: 'Choose two different songs.' };
  }

  const db = getDb();
  try {
    const movedPerformances = await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: song.id })
        .from(song)
        .where(inArray(song.id, [parsed.data.fromSongId, parsed.data.toSongId]));
      if (rows.length !== 2) throw new Error('Song not found.');

      const sourceTags = await tx
        .select({ tag: songTag.tag })
        .from(songTag)
        .where(eq(songTag.songId, parsed.data.fromSongId));
      if (sourceTags.length > 0) {
        await tx
          .insert(songTag)
          .values(sourceTags.map((row) => ({ songId: parsed.data.toSongId, tag: row.tag })))
          .onConflictDoNothing();
      }

      const updated = await tx
        .update(performance)
        .set({ songId: parsed.data.toSongId, updatedAt: new Date() })
        .where(eq(performance.songId, parsed.data.fromSongId))
        .returning({ id: performance.id });

      await tx.delete(songTag).where(eq(songTag.songId, parsed.data.fromSongId));
      await tx.delete(song).where(eq(song.id, parsed.data.fromSongId));
      return updated.length;
    });

    revalidatePath(`/admin/songs/${parsed.data.toSongId}`);
    revalidatePublicPath('/songs/[id]');
    revalidatePublicPath('/songs');
    return { ok: true, toSongId: parsed.data.toSongId, movedPerformances };
  } catch (err) {
    if (err instanceof Error && err.message === 'Song not found.') {
      return { ok: false, error: err.message };
    }
    if (isUndefinedTableError(err)) {
      return { ok: false, error: 'Music catalog is not migrated yet.' };
    }
    throw err;
  }
}

function normalizeOptionalString(value: FormDataEntryValue | null): string | null {
  const s = typeof value === 'string' ? value.trim() : '';
  return s || null;
}

function normalizeOptionalInt(value: FormDataEntryValue | null): number | null {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return null;
  const n = Number(s);
  return Number.isInteger(n) ? n : null;
}

function parseTags(value: FormDataEntryValue | null): string[] {
  const s = typeof value === 'string' ? value : '';
  const seen = new Set<string>();
  for (const raw of s.split(/[\n,]/)) {
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (tag) seen.add(tag);
  }
  return Array.from(seen);
}
