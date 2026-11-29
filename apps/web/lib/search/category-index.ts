/**
 * Client-side category autocomplete index — the game-category counterpart to
 * `channel-index.ts`, and for the same reason: the vocabulary is small and
 * static enough (873 free-form game names, ~30 KB of JSON) that matching it
 * in the browser is instant, where a server round-trip per keystroke would
 * cost ~540 ms of Postgres time each (see the note in
 * `app/api/categories/index/route.ts`).
 *
 * Streams stay server-side; categories, like channels, do not.
 *
 * The static half of the vocabulary — curated slugs (`apex`, `valorant`) and
 * stream types (雑談 / 歌枠 / 同時視聴 / コラボ / フリーチャット, with their
 * romaji and Chinese aliases) — is compiled into the bundle already via
 * `suggestCategories`, so the fetched document carries only what the
 * classifier invented. `mergeCategoryHits` folds the two together with the
 * same rules the `/search` page section uses.
 */

import { mergeCategoryHits, type CategoryHit } from '@/lib/streams/categories';
import { expandGameQuery, normalizeSearchText } from '@/lib/streams/game-aliases';

export type { CategoryHit };

interface IndexGame {
  label: string;
  count: number;
}

interface IndexState {
  games: IndexGame[];
  /** Lowercased labels + their word splits, parallel-indexed with `games`. */
  normalized: Array<{ label: string; words: string[] }>;
}

let cached: IndexState | null = null;
let inflight: Promise<IndexState> | null = null;
// A refused or failed fill (on D1 the index is a budgeted search class and
// can answer 429/503) is retried after a cool-down rather than on every
// keystroke, which would spend the typeahead rate limit it shares.
const RETRY_AFTER_FAILURE_MS = 30_000;
let retryAt = 0;

function normalize(games: IndexGame[]): IndexState['normalized'] {
  return games.map((g) => {
    // NFKC + kana folding rather than a bare toLowerCase, so the label is
    // compared on the same footing as a normalised query.
    const label = normalizeSearchText(g.label);
    return {
      label,
      // Same separator set as the channel index. CJK titles that split into
      // one token fall through to the substring branch, which is the intent.
      words: label.split(/[\s\-_/.()【】「」｜|·:：、]+/).filter(Boolean),
    };
  });
}

async function fetchCategoryIndex(): Promise<IndexState> {
  const res = await fetch('/api/categories/index');
  if (!res.ok) throw new Error(`category index ${res.status}`);
  const data = (await res.json()) as { games: IndexGame[] };
  return { games: data.games, normalized: normalize(data.games) };
}

export async function loadCategoryIndex(): Promise<IndexState> {
  if (cached) return cached;
  if (inflight) return inflight;
  if (Date.now() < retryAt) throw new Error('category index unavailable');
  // `.then` handlers run after `inflight` is assigned, so a failure always
  // clears it.
  inflight = fetchCategoryIndex().then(
    (state) => {
      cached = state;
      inflight = null;
      return state;
    },
    (error: unknown) => {
      inflight = null;
      retryAt = Date.now() + RETRY_AFTER_FAILURE_MS;
      throw error;
    },
  );
  return inflight;
}

/**
 * Score a game name against a normalised query. Mirrors `scoreChannel`'s
 * bands so the two groups in the dropdown rank on a comparable scale:
 *   1000 — exact
 *    800 — reached through a kana/romaji alias (モンハン → Monster Hunter)
 *    700 — label starts with query
 *    400 — a word inside the label starts with query ("hunter" → Monster Hunter)
 *    100 + (60 - position) — substring; earlier is better
 *      0 — no overlap
 *
 * The alias band sits just under an exact match and above everything else:
 * someone who typed モンハン meant the Monster Hunter series and nothing
 * else, so those titles outrank whatever the raw string happens to brush
 * against. `aliasHits` is resolved once per query by the caller rather than
 * per game — it's a scan of the alias table, not of the 871-game index.
 */
function scoreGame(
  norm: IndexState['normalized'][number],
  q: string,
  aliasHits: readonly string[],
): number {
  if (norm.label === q) return 1000;
  for (const canonical of aliasHits) {
    if (norm.label.includes(canonical)) return 800;
  }
  if (norm.label.startsWith(q)) return 700;
  for (const w of norm.words) {
    if (w.startsWith(q)) return 400;
  }
  const idx = norm.label.indexOf(q);
  if (idx >= 0) return 100 + Math.max(0, 60 - idx);
  return 0;
}

/**
 * Category suggestions for a query: the static vocabulary first, then the
 * classifier's game names by match quality and then by archive size — of two
 * equally-good name matches, the one with 3,000 streams behind it is the more
 * useful destination.
 */
export function searchCategoryIndex(
  state: IndexState,
  query: string,
  limit = 5,
): CategoryHit[] {
  const q = normalizeSearchText(query);
  if (!q) return [];
  // Normalised here so `scoreGame` can compare against pre-normalised labels.
  const aliasHits = expandGameQuery(query).map(normalizeSearchText);
  const hits: Array<{ score: number; game: IndexGame }> = [];
  for (let i = 0; i < state.normalized.length; i++) {
    const s = scoreGame(state.normalized[i]!, q, aliasHits);
    if (s > 0) hits.push({ score: s, game: state.games[i]! });
  }
  hits.sort((a, b) => b.score - a.score || b.game.count - a.game.count);
  // Over-fetch before the merge: static entries absorb some of these rows
  // (the curated `apex` swallows "Apex Legends"), so slicing to `limit`
  // first would leave the list short.
  return mergeCategoryHits(
    query,
    hits.slice(0, limit * 3).map((h) => h.game),
    limit,
  );
}
