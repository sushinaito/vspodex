/**
 * Client-side channel autocomplete index. Fetches the full approved-channel
 * roster once and matches in-browser so channel suggestions appear at
 * keystroke speed (no network on the typeahead path). The list is small —
 * a few hundred rows of ~70 bytes JSON each — so a hand-rolled scoring
 * function beats pulling in a full search lib for what amounts to four
 * substring checks plus a sort.
 *
 * Streams stay server-side: titles are unbounded in count, dynamic, and
 * full-text search over them belongs in Postgres pg_trgm.
 */

/** The three fields every channel matcher on the site reads. */
export interface SearchableChannel {
  displayName: string;
  slug: string;
  aliases: string[] | null;
}

export interface ChannelIndexEntry extends SearchableChannel {
  id: string;
  slug: string;
  avatarUrl: string | null;
  primaryPlatform: string;
  country: string | null;
  accentColor: string | null;
  generation: string | null;
  legacyTeam: string | null;
}

interface IndexState {
  entries: ChannelIndexEntry[];
  // Lowercased copies of displayName + slug, parallel-indexed with entries.
  // Pre-computed so each keystroke is a flat scan with no toLowerCase cost.
  normalized: Array<{
    name: string;
    slug: string;
    words: string[];
    aliases: string[];
  }>;
}

let cached: IndexState | null = null;
let inflight: Promise<IndexState> | null = null;

function normalize(entries: readonly SearchableChannel[]): IndexState['normalized'] {
  return entries.map((c) => {
    const name = c.displayName.toLowerCase();
    return {
      name,
      slug: c.slug.toLowerCase(),
      // Split on common separators. Empty strings are filtered so single-token
      // CJK names ("夢野あかり") still get a single-element word list and the
      // word-prefix branch becomes a no-op for them — substring carries the
      // match instead.
      words: name.split(/[\s\-_/.()【】「」｜|·、]+/).filter(Boolean),
      aliases: (c.aliases ?? []).map((a) => a.toLowerCase()),
    };
  });
}

export async function loadChannelIndex(): Promise<IndexState> {
  if (cached) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    const res = await fetch('/api/channels/index');
    if (!res.ok) throw new Error(`channel index ${res.status}`);
    const data = (await res.json()) as { channels: ChannelIndexEntry[] };
    const state: IndexState = {
      entries: data.channels,
      normalized: normalize(data.channels),
    };
    cached = state;
    inflight = null;
    return state;
  })();
  return inflight;
}

/**
 * Score a channel against a (lowercased) query. Higher is better; 0 means
 * "no match, drop". Score bands:
 *   1000 — exact match on name, slug, or any alias
 *    700 — name, slug, or alias starts with query
 *    400 — any word inside the name starts with query
 *    300 — alias contains query (substring)
 *    100 + (max - position) — substring match in name/slug; earlier = higher
 *      0 — no overlap at all
 */
function scoreChannel(
  norm: IndexState['normalized'][number],
  q: string,
): number {
  if (norm.name === q || norm.slug === q) return 1000;
  for (const a of norm.aliases) {
    if (a === q) return 1000;
  }
  if (norm.name.startsWith(q) || norm.slug.startsWith(q)) return 700;
  for (const a of norm.aliases) {
    if (a.startsWith(q)) return 700;
  }
  for (const w of norm.words) {
    if (w.startsWith(q)) return 400;
  }
  for (const a of norm.aliases) {
    if (a.includes(q)) return 300;
  }
  const idx = norm.name.indexOf(q);
  if (idx >= 0) return 100 + Math.max(0, 60 - idx);
  const sIdx = norm.slug.indexOf(q);
  if (sIdx >= 0) return 100 + Math.max(0, 60 - sIdx);
  return 0;
}

/**
 * Rank an arbitrary channel-shaped list against a query with the same bands
 * as the header typeahead, best first; empty for an empty query. For callers
 * that already hold the rows (the welcome picker) and would otherwise grow a
 * second, unranked `includes()` matcher over the same three fields.
 */
export function rankChannels<T extends SearchableChannel>(
  channels: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const normalized = normalize(channels);
  const hits: Array<{ score: number; entry: T }> = [];
  for (let i = 0; i < normalized.length; i++) {
    const s = scoreChannel(normalized[i]!, q);
    if (s > 0) hits.push({ score: s, entry: channels[i]! });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.map((h) => h.entry);
}

export function searchChannelIndex(
  state: IndexState,
  query: string,
  limit = 8,
): ChannelIndexEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: Array<{ score: number; entry: ChannelIndexEntry }> = [];
  for (let i = 0; i < state.normalized.length; i++) {
    const s = scoreChannel(state.normalized[i]!, q);
    if (s > 0) hits.push({ score: s, entry: state.entries[i]! });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit).map((h) => h.entry);
}
