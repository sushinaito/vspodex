/**
 * Agency / group alias map for the /search page.
 *
 * Today, typing "hololive" / "nijisanji" / "ぶいすぽ" into /search returns
 * 0 channels because none of those strings appear in any channel's
 * `displayName` or `slug`. The DB schema exposes `channel.legacyTeam`
 * (text) which is currently populated only by the VSpo seed script with
 * one of `'LVG'`, `'IBG'`, `'CRG'` — the three internal VSpo sub-units
 * (Lupinus Virtual Games / Iris Black Games / Cattleya Regina Games).
 *
 * This module gives the search query a static alias → teamKey[] map so
 * a user-typed term like `vspo` / `ぶいすぽ` / `cattleya` can be expanded
 * into the set of `legacyTeam` values whose rows should also be returned.
 * Lookup is case-insensitive: a match fires on either exact equality with
 * a curated alias, or on the alias appearing as a substring of the query
 * (so `q="cattleya regina cup"` still hits `'cattleya regina'`). The
 * reverse direction — query as a substring of a multi-word alias — is
 * intentionally rejected to avoid generic words like `games` / `virtual`
 * pulling in an entire agency.
 *
 * Dormant groups (hololive, nijisanji) are declared up front so the
 * runtime path is wired and the alias map only needs an `legacyTeam`
 * backfill — no code change — to start returning rows. Until then those
 * entries are inert because no `channel` row currently carries those
 * team keys.
 *
 * TODO(F5): once `legacyTeam` is populated for non-VSpo channels (e.g.
 * `'hololive'`, `'nijisanji'`, `'noripro'`, ...), expand the alias map
 * accordingly. The schema column already exists — no migration needed.
 */

interface GroupAliasEntry {
  /**
   * One or more `channel.legacyTeam` values that this alias expands into.
   * Multiple keys is the common case for umbrella terms like "VSpo!" which
   * covers every sub-unit row.
   */
  teamKeys: string[];
  /**
   * Search aliases (case-insensitive). The user query matches an entry
   * if `q.toLowerCase()` equals an alias, OR the alias is a substring of
   * the query (e.g. `q="cattleya regina cup"` still fires the `'cattleya
   * regina'` alias). We deliberately do NOT match when the QUERY is a
   * substring of the alias — that direction produces false positives for
   * generic words inside multi-word aliases (`q=games` would otherwise
   * pull in every Lupinus Virtual Games channel). Aliases should be
   * written in their natural form (kana / kanji / latin); the comparison
   * lower-cases both sides.
   */
  aliases: string[];
  /**
   * Optional human-readable label for the matched group. Surfaced in the
   * UI hint ("Showing channels in <label>"). Defaults to teamKeys.join('/')
   * when omitted.
   */
  label?: string;
}

/**
 * Static alias map. Order matters only as a tiebreaker — the first entry
 * whose aliases match wins for the `label` shown to the user, but the
 * matched team keys from every entry are unioned together.
 */
export const GROUP_ALIASES: GroupAliasEntry[] = [
  // VSpo umbrella — every sub-unit. Aliases cover the canonical brand
  // spellings the wider community uses.
  {
    teamKeys: ['LVG', 'IBG', 'CRG'],
    aliases: ['vspo', 'ぶいすぽ', 'ブイスポ', 'v☆sports', 'vsports', 'virtual esports'],
    label: 'VSpo!',
  },
  // VSpo sub-units. Searching the team's full name should surface its
  // members even though the displayName field doesn't contain "Lupinus".
  {
    teamKeys: ['LVG'],
    aliases: ['lupinus', 'lupinus virtual games', 'lvg'],
    label: 'Lupinus Virtual Games',
  },
  {
    teamKeys: ['IBG'],
    aliases: ['iris', 'iris black', 'iris black games', 'ibg'],
    label: 'Iris Black Games',
  },
  {
    teamKeys: ['CRG'],
    aliases: ['cattleya', 'cattleya regina', 'cattleya regina games', 'crg'],
    label: 'Cattleya Regina Games',
  },
  // Dormant groups — declared so the runtime path is plumbed. These fire
  // a teamKey lookup that currently returns 0 channels (no `channel` row
  // has `legacyTeam` set to these values yet). Backfilling `legacyTeam`
  // for those channels is a pure data change — no code change needed.
  {
    teamKeys: ['hololive', 'hololive-jp', 'hololive-en', 'hololive-id'],
    aliases: [
      'hololive',
      'ホロライブ',
      'ホロ',
      'hololive jp',
      'hololive en',
      'hololive id',
      'holo',
    ],
    label: 'hololive',
  },
  {
    teamKeys: ['nijisanji', 'nijisanji-jp', 'nijisanji-en'],
    aliases: ['nijisanji', 'にじさんじ', 'にじ', 'niji'],
    label: 'NIJISANJI',
  },
];

/**
 * Returns true if `q` matches `alias` after case-folding. A match is one of:
 *   1. exact equality (`q=vspo` vs alias `'vspo'`, or CJK `q=ホロ` vs `'ホロ'`);
 *   2. the alias is a non-trivial substring of the query — i.e. the user
 *      typed the curated alias plus extra context, e.g. `q="cattleya
 *      regina cup"` against alias `'cattleya regina'`, or `q="ぶいすぽ！"`
 *      against `'ぶいすぽ'`.
 *
 * We deliberately do NOT fire when the query is a substring of the alias
 * (the prior `al.includes(ql)` branch). That direction produced false
 * positives for generic words sitting inside multi-word aliases:
 * `q=games` matched `'lupinus virtual games'`, returning every LVG
 * channel under a "Lupinus Virtual Games" banner, and `q=virtual` matched
 * the umbrella alias `'virtual esports'`. If a user wants to expand into
 * an agency they should type a curated alias (or a query that contains
 * one) — anything else risks a generic word swallowing an entire group.
 *
 * Both inputs are lower-cased BEFORE comparison per spec — we never
 * trust the caller to pre-normalize.
 */
export function aliasMatches(q: string, alias: string): boolean {
  const ql = q.toLowerCase();
  const al = alias.toLowerCase();
  if (ql.length === 0 || al.length === 0) return false;
  if (ql === al) return true;
  return ql.includes(al);
}

interface AliasExpansion {
  /** Union of `legacyTeam` values to OR-match in the channels query. */
  teamKeys: string[];
  /** Human-readable label for the UI hint. `null` if no alias fired. */
  label: string | null;
}

/**
 * Expand a free-form search query into the set of `channel.legacyTeam`
 * values it should also pull in. Returns `{ teamKeys: [], label: null }`
 * when the query doesn't match any alias — the caller can then skip the
 * alias branch and use only the direct displayName/slug ILIKE filter.
 *
 * Matching is case-insensitive (both sides lower-cased). A match fires
 * when the query exactly equals a curated alias, or when an alias is a
 * substring of the query. Both `q=ホロライブ` and `q=ホロ` therefore hit
 * the hololive entry — there's an explicit `'ホロ'` alias.
 */
export function expandAliasesToTeams(q: string): AliasExpansion {
  const trimmed = q.trim();
  if (trimmed.length === 0) return { teamKeys: [], label: null };

  const matchedKeys = new Set<string>();
  let label: string | null = null;
  for (const entry of GROUP_ALIASES) {
    const hit = entry.aliases.some((a) => aliasMatches(trimmed, a));
    if (!hit) continue;
    for (const k of entry.teamKeys) matchedKeys.add(k);
    // First-match wins for the UI label. Multiple entries can still
    // contribute team keys via the union above.
    if (label === null) label = entry.label ?? entry.teamKeys.join('/');
  }

  return { teamKeys: [...matchedKeys], label };
}
