import {
  getDb,
  song,
  songTag,
  performance,
  eq,
  asc,
  sql,
  type SongType,
} from '@tsukimi/db';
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
  const db = getDb();
  try {
    const [songRows, tagRows, countRows] = await Promise.all([
      db
        .select({
          id: song.id,
          canonicalTitle: song.canonicalTitle,
          romanizedTitle: song.romanizedTitle,
          originalArtist: song.originalArtist,
          songType: song.songType,
          releaseYear: song.releaseYear,
          language: song.language,
          isVspoOriginal: song.isVspoOriginal,
          notes: song.notes,
          updatedAt: song.updatedAt,
        })
        .from(song)
        .where(eq(song.id, songId))
        .limit(1),
      db
        .select({ tag: songTag.tag })
        .from(songTag)
        .where(eq(songTag.songId, songId))
        .orderBy(asc(songTag.tag)),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(performance)
        .where(eq(performance.songId, songId)),
    ]);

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
