import {getAdminSongStore} from '@/lib/music/admin-song-store';
import type {SongType} from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError } from '@/lib/db/undefined-table';

export interface AdminSongDetail {
  id: string;
  canonicalTitle: string;
  romanizedTitle: string | null;
  originalArtist: string | null;
  songType: SongType;
  releaseYear: number | null;
  language: string | null;
  isVspoOriginal: boolean;
  notes: string | null;
  tags: string[];
  performanceCount: number;
  updatedAt: Date;
}

interface SongMergePreview {
  from: AdminSongDetail;
  to: AdminSongDetail;
}

export async function getAdminSongDetail(songId: string): Promise<AdminSongDetail | null> {
  if (skipBuildTimeQuery()) return null;

  try {
    const [songRows, tagRows, countRows] = await getAdminSongStore().detail(songId);

    const row = songRows[0];
    if (!row) return null;
    return {
      ...row,
      tags: tagRows.map((t) => t.tag),
      performanceCount: countRows[0]?.n ?? 0,
    };
  } catch (err) {
    if (isUndefinedTableError(err)) return null;
    throw err;
  }
}

export async function getSongMergePreview(
  fromSongId: string,
  toSongId: string,
): Promise<SongMergePreview | null> {
  const [from, to] = await Promise.all([
    getAdminSongDetail(fromSongId),
    getAdminSongDetail(toSongId),
  ]);
  if (!from || !to) return null;
  return { from, to };
}
