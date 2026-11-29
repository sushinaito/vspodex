/**
 * Client-side song autocomplete index — third of the cached vocabularies,
 * after channels and categories, and the smallest of the three (313 songs,
 * ~20 KB).
 *
 * Shares `matchSongs` with the server-rendered /search section, so the
 * dropdown and the results page can never disagree about what a query
 * matches. The normalisation (and the reason it can't be SQL) lives in
 * `@/lib/music/song-match`.
 */

import {
  matchSongs,
  normalizeSongs,
  type SongIndexEntry,
} from '@/lib/music/song-match';

export type { SongIndexEntry };

interface IndexState {
  entries: SongIndexEntry[];
  normalized: ReturnType<typeof normalizeSongs>;
}

let cached: IndexState | null = null;
let inflight: Promise<IndexState> | null = null;

export async function loadSongIndex(): Promise<IndexState> {
  if (cached) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    const res = await fetch('/api/songs/index');
    if (!res.ok) throw new Error(`song index ${res.status}`);
    const data = (await res.json()) as { songs: SongIndexEntry[] };
    const state: IndexState = {
      entries: data.songs,
      // Normalised once at load, not per keystroke.
      normalized: normalizeSongs(data.songs),
    };
    cached = state;
    inflight = null;
    return state;
  })();
  return inflight;
}

export function searchSongIndex(
  state: IndexState,
  query: string,
  limit = 4,
): SongIndexEntry[] {
  return matchSongs(state.entries, state.normalized, query, { limit }).rows;
}
