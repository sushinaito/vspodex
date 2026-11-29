'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import {getAdminSongStore} from '@/lib/music/admin-song-store';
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

  const now = new Date();
  try {
    const updated = await getAdminSongStore().update(songId, parsed.data, now);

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

  try {
    const movedPerformances = await getAdminSongStore().merge(parsed.data.fromSongId, parsed.data.toSongId);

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
