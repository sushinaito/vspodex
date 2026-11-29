/**
 * Song matching for search — one pure scorer, shared by every surface.
 *
 * Deliberately does NOT read `song.romanized_title`. That column is
 * populated for 0 of 313 rows while 242 titles are Japanese, so the
 * `romanizedTitle ILIKE` arm in `listSongsForBrowse` has never matched
 * anything: 「君の知らない物語」 could not be found by typing "kimi no
 * shiranai monogatari", and adding the column to a new query would just
 * spread dead code. Titles are matched in the script they are actually
 * stored in, with `normalizeSearchText` folding the kana differences an IME
 * leaves behind — the same normaliser the game aliases use, so ひすてりっく
 * finds 「ヒステリックナイトガール」.
 *
 * Matching happens in memory rather than in SQL because folding hiragana
 * onto katakana is not something ILIKE can do, and because the catalogue is
 * 313 songs — roughly 3 KB of titles. Scanning it is cheaper than the
 * round-trip that would fetch a filtered slice of it.
 *
 * Client-safe: no Drizzle imports, so the browser autocomplete index and the
 * server-rendered /search section run identical code and can never disagree
 * about what matches.
 */

import { normalizeSearchText } from '@/lib/streams/game-aliases';

/** The fields search needs. A subset of `SongCardRow`, deliberately small. */
export interface SongIndexEntry {
  id: string;
  title: string;
  artist: string | null;
  /** 'cover' | 'original' | 'group_release'. */
  songType: string;
  isVspoOriginal: boolean;
  performanceCount: number;
}

interface NormalizedSong {
  title: string;
  artist: string;
  /** Title split on separators, so a query can match an interior word. */
  words: string[];
}

export function normalizeSongs(entries: readonly SongIndexEntry[]): NormalizedSong[] {
  return entries.map((s) => {
    const title = normalizeSearchText(s.title);
    return {
      title,
      artist: normalizeSearchText(s.artist ?? ''),
      // Japanese titles usually collapse to a single token, which is fine —
      // the substring band carries them. The split earns its keep on Latin
      // and on bracketed / punctuated titles.
      words: title.split(/[\s\-_/.()（）【】「」『』｜|·:：、,]+/).filter(Boolean),
    };
  });
}

/**
 * Score one song against a normalised query. Bands mirror `scoreChannel` and
 * `scoreGame` so every group in the dropdown ranks on a comparable scale:
 *
 *   1000 — exact title
 *    800 — exact artist ("YOASOBI" should lead with that artist's songs)
 *    700 — title starts with the query
 *    500 — artist starts with the query
 *    400 — a word inside the title starts with the query
 *    300 — artist contains the query
 *    100 + (60 - position) — title substring; earlier is better
 *      0 — no overlap
 */
function scoreSong(norm: NormalizedSong, q: string): number {
  if (norm.title === q) return 1000;
  if (norm.artist && norm.artist === q) return 800;
  if (norm.title.startsWith(q)) return 700;
  if (norm.artist && norm.artist.startsWith(q)) return 500;
  for (const w of norm.words) {
    if (w.startsWith(q)) return 400;
  }
  if (norm.artist && norm.artist.includes(q)) return 300;
  const idx = norm.title.indexOf(q);
  if (idx >= 0) return 100 + Math.max(0, 60 - idx);
  return 0;
}

export interface SongMatchPage {
  rows: SongIndexEntry[];
  total: number;
}

/**
 * Songs matching `query`, best first, ties broken by how many performances
 * back the song — of two equally-good title matches, the one six members
 * have covered is the more useful destination.
 *
 * Returns the full match count alongside the requested slice so the /search
 * section can render a real total rather than a limit+1 probe. Counting is
 * free here: the scan already visited every row.
 */
export function matchSongs(
  entries: readonly SongIndexEntry[],
  normalized: readonly NormalizedSong[],
  query: string,
  opts: { limit: number; offset?: number },
): SongMatchPage {
  const q = normalizeSearchText(query);
  if (!q) return { rows: [], total: 0 };
  const hits: Array<{ score: number; entry: SongIndexEntry }> = [];
  for (let i = 0; i < normalized.length; i++) {
    const score = scoreSong(normalized[i]!, q);
    if (score > 0) hits.push({ score, entry: entries[i]! });
  }
  hits.sort(
    (a, b) => b.score - a.score || b.entry.performanceCount - a.entry.performanceCount,
  );
  const offset = opts.offset ?? 0;
  return {
    rows: hits.slice(offset, offset + opts.limit).map((h) => h.entry),
    total: hits.length,
  };
}

/** Convenience for callers holding only the entries (normalises on the fly). */
export function matchSongList(
  entries: readonly SongIndexEntry[],
  query: string,
  opts: { limit: number; offset?: number },
): SongMatchPage {
  return matchSongs(entries, normalizeSongs(entries), query, opts);
}
