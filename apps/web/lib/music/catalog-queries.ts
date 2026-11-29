import type {Platform,SongType,PerformanceType} from '@tsukimi/db';
import {getSongCatalogStore} from '@/lib/music/catalog-store';
import { cachedQuery } from '@/lib/cached-query';
import { matchSongList, type SongIndexEntry } from '@/lib/music/song-match';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError as isUndefinedTable } from '@/lib/db/undefined-table';

interface SongCardRow {
  id: string;
  canonicalTitle: string;
  romanizedTitle: string | null;
  originalArtist: string | null;
  songType: SongType;
  releaseYear: number | null;
  isVspoOriginal: boolean;
  performanceCount: number;
  /** First-seen / oldest released_at across approved performances. */
  firstReleasedAt: Date | null;
}

export interface SongDetail {
  id: string;
  canonicalTitle: string;
  romanizedTitle: string | null;
  originalArtist: string | null;
  songType: SongType;
  releaseYear: number | null;
  language: string | null;
  isVspoOriginal: boolean;
  notes: string | null;
}

export interface SongPerformanceRow {
  id: string;
  performanceType: PerformanceType;
  platform: Platform;
  platformVideoId: string;
  titleRaw: string;
  thumbnailUrl: string | null;
  releasedAt: Date | null;
  durationSeconds: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

const PAGE_SIZE = 48;

/**
 * The whole browsable catalogue, trimmed to the fields search needs.
 *
 * Search matches this in memory rather than with SQL because the useful
 * comparison — hiragana folded onto katakana, so ひすてりっく finds
 * 「ヒステリックナイトガール」 — is not something ILIKE can express. Handing
 * the full list to `matchSongs` gets that for free.
 *
 * Affordable because the catalogue is small and stays small: 313 songs, all
 * of which have an approved performance, totalling ~3 KB of titles and
 * artists. One cached query beats a filtered round-trip per keystroke, and
 * the same rows are what /api/songs/index serves to the browser.
 */
export const listSongIndex = cachedQuery(
  async (): Promise<SongIndexEntry[]> => {
    if (skipBuildTimeQuery()) return [];

    try {
      const rows = await getSongCatalogStore().index();
      return rows.map((r) => ({ ...r, performanceCount: Number(r.performanceCount) }));
    } catch (err) {
      if (isUndefinedTable(err)) return [];
      throw err;
    }
  },
  ['list-song-index'],
  { revalidate: 300, tags: ['songs'] },
);

/**
 * Songs that have at least one approved & active performance, sorted by
 * performance count desc (most-covered first), then alphabetically.
 */
export async function listSongsForBrowse(opts: {
  page: number;
  q: string | null;
}): Promise<{ rows: SongCardRow[]; pageSize: number; total: number }> {
  if (skipBuildTimeQuery()) {
    return { rows: [], pageSize: PAGE_SIZE, total: 0 };
  }

  const offset = Math.max(0, (opts.page - 1) * PAGE_SIZE);


  if (opts.q && opts.q.trim()) {
    // Ranking and filtering happen in `matchSongList`, against the cached
    // catalogue, because the comparison this page needs cannot be written as
    // SQL. Two reasons, both measured:
    //
    //   1. ILIKE cannot fold hiragana onto katakana, so 「ヒステリックナイト
    //      ガール」 was reachable only by typing it in katakana — never by
    //      ひすてりっく, which is the same word one IME convert-key away.
    //   2. The `romanizedTitle` arm this replaces was dead code. The column is
    //      populated for 0 of 313 rows while 242 titles are Japanese, so
    //      "kimi no shiranai monogatari" never found 「君の知らない物語」 and
    //      never would have.
    //
    // SQL is still what fetches the display fields — the matcher only decides
    // which songs, and in what order.
    const matched = matchSongList(await listSongIndex(), opts.q, {
      limit: PAGE_SIZE,
      offset,
    });
    if (matched.rows.length === 0) {
      return { rows: [], pageSize: PAGE_SIZE, total: matched.total };
    }
    const order = matched.rows.map((r) => r.id);

    const rows = await getSongCatalogStore().matched(order);
    // Restore relevance order: an IN () query comes back in whatever order the
    // planner likes, which would silently discard the ranking.
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      rows: order.flatMap((id) => {
        const r = byId.get(id);
        return r ? [r] : [];
      }),
      pageSize: PAGE_SIZE,
      total: matched.total,
    };
  }

  try {
    const [rows, totalRows] = await getSongCatalogStore().browse(offset);

    return {
      rows,
      pageSize: PAGE_SIZE,
      total: totalRows[0]?.n ?? 0,
    };
  } catch (err) {
    if (isUndefinedTable(err)) return { rows: [], pageSize: PAGE_SIZE, total: 0 };
    throw err;
  }
}

export async function getSongDetail(songId: string): Promise<SongDetail | null> {
  if (skipBuildTimeQuery()) return null;

  try {
    const rows = await getSongCatalogStore().detail(songId);
    return rows[0] ?? null;
  } catch (err) {
    if (isUndefinedTable(err)) return null;
    throw err;
  }
}

export async function listPerformancesForSong(songId: string): Promise<SongPerformanceRow[]> {
  if (skipBuildTimeQuery()) return [];

  try {
    const rows = await getSongCatalogStore().performances(songId);

    return rows.map((r) => ({
      id: r.id,
      performanceType: r.performanceType,
      platform: r.platform,
      platformVideoId: r.platformVideoId,
      titleRaw: r.titleRaw,
      thumbnailUrl: r.thumbnailUrl,
      releasedAt: r.releasedAt,
      durationSeconds: r.durationSeconds,
      channel: {
        id: r.channelId,
        slug: r.channelSlug,
        displayName: r.channelDisplayName,
        avatarUrl: r.channelAvatarUrl,
      },
    }));
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}
