/**
 * Team-roster footer detection — the single source of truth shared by every
 * surface that reads a stream DESCRIPTION as collaboration signal.
 *
 * VSpo talents pin a fixed sub-unit roster block at the bottom of every
 * description (Lupinus Virtual Games / Iris Black Games / Crepuscolo; also
 * 公式メンバー / ぶいすぽメンバー一覧). Toto's LVG block, for instance, lists
 * 花芽すみれ / 花芽なずな / 小雀とと / 一ノ瀬うるは with their handles — on a solo
 * DBD stream and on a 5-person LoL collab alike. A naive substring scan reads
 * that as "Toto's description mentions Nazuna" and chips them onto each
 * other's unrelated streams.
 *
 * The remedy every caller applies is the same: when a description trips
 * {@link hasRosterFooterPattern}, restrict the match surface to the stream's
 * TITLE. Titles are short and reflect what the broadcast is actually about —
 * a real collab names its participants there.
 *
 * Lives in @tsukimi/db (not the worker) because both runtimes need it: the
 * worker's reverse-mention linker and phantom-collab cleanup, and the web
 * app's Source C token fallbacks.
 */

/**
 * Minimal shape the detector needs from a roster channel. Satisfied by the
 * worker's `HostTokens` and the web app's `ChannelTokens` alike.
 */
export interface ChipTokenBearer {
  channelId: string;
  /** Chip-quality tokens — see {@link chipTokenMatches} for the rules. */
  chipTokens: readonly string[];
}

/** True when every char is 7-bit ASCII — the roster/collab token rules switch on this. */
export function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/**
 * True if `haystack` contains `token` as a chip-quality match.
 *
 *   - ASCII tokens: must be flanked by non-word characters (or string
 *     edges). Plain `includes` falls into substring traps like
 *     "@Nemu**riko**meru" matching the alias "riko" — every adjacent char
 *     is `\w`, so the alias is buried inside a longer word and shouldn't
 *     promote that channel to a chip. Anchor with `\b` (case-insensitive).
 *
 *   - Non-ASCII tokens: substring is the only sensible test. Japanese has
 *     no word boundaries at the regex level, so `\b` would always pass and
 *     the check would be a no-op. CJK aliases tend to be distinctive proper
 *     nouns ("はなび") so substring collisions are rare in practice.
 *
 * Tokens are pre-lowercased; haystack must be too. Both come through the same
 * `.toLowerCase()` so the regex is built case-sensitive (slightly faster).
 */
export function chipTokenMatches(haystack: string, token: string): boolean {
  if (!isAscii(token)) return haystack.includes(token);
  // Escape regex metachars in the token. Slugs and handles can contain
  // hyphens, dots, underscores; '@' is the most common punct in handles.
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\W)${escaped}(?:$|\\W)`).test(haystack);
}

/**
 * Threshold for {@link hasRosterFooterPattern}. A description naming this many
 * DISTINCT other roster talents is treated as containing a team-roster footer.
 *
 * 3 is the smallest number that distinguishes a footer from a real 2-person
 * collab mention. Sub-units pinned in VSpo descriptions (LVG / IBG / CRG) are
 * typically 3–4 talents; org-wide rosters are larger. A real 4-person collab
 * description would also trip this gate, but in that case the title names the
 * participants — which is exactly the surface callers fall back to.
 */
const ROSTER_FOOTER_TALENT_THRESHOLD = 3;

/**
 * True if `description` names ≥{@link ROSTER_FOOTER_TALENT_THRESHOLD} DISTINCT
 * roster talents OTHER than `sourceChannelId` (the description's owner).
 *
 * Callers should treat a match landing in such a description as ambiguous and
 * fall back to title-only matching rather than trusting it as collab signal.
 *
 * Title is intentionally excluded from the count — a genuine 4-person collab
 * title naturally names all participants, and folding it in would mark every
 * real collab as a "footer".
 *
 * `channels` accepts either an iterable of roster entries or the
 * channelId-keyed Map the worker already builds.
 */
export function hasRosterFooterPattern(
  description: string,
  sourceChannelId: string,
  channels: Iterable<ChipTokenBearer> | ReadonlyMap<string, ChipTokenBearer>,
): boolean {
  if (!description) return false;
  const lower = description.toLowerCase();
  // A Map is itself iterable, but over [key, value] tuples — normalise to its
  // values so callers can pass either shape without adapting at the call site.
  const entries: Iterable<ChipTokenBearer> =
    typeof (channels as ReadonlyMap<string, ChipTokenBearer>).values === 'function' &&
    !Array.isArray(channels)
      ? (channels as ReadonlyMap<string, ChipTokenBearer>).values()
      : (channels as Iterable<ChipTokenBearer>);
  let distinct = 0;
  for (const tokens of entries) {
    if (tokens.channelId === sourceChannelId) continue;
    if (tokens.chipTokens.some((tok) => chipTokenMatches(lower, tok))) {
      distinct += 1;
      if (distinct >= ROSTER_FOOTER_TALENT_THRESHOLD) return true;
    }
  }
  return false;
}

/**
 * The text a token scan should run against for one stream, given the
 * roster-footer rule. Returns the lowercased title alone when the description
 * is footer-shaped, otherwise title + description.
 *
 * Centralised so the three Source C call sites in the web app and the two
 * worker call sites can't drift on what "downgrade to title-only" means.
 */
export function collabHaystack(
  title: string,
  description: string | null | undefined,
  sourceChannelId: string,
  channels: Iterable<ChipTokenBearer> | ReadonlyMap<string, ChipTokenBearer>,
): string {
  const desc = description ?? '';
  if (hasRosterFooterPattern(desc, sourceChannelId, channels)) {
    return title.toLowerCase();
  }
  return `${title}\n${desc}`.toLowerCase();
}
