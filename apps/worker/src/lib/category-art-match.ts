/**
 * Name matching for the category box-art job — pure, so it can be tested
 * without Twitch.
 *
 * The classifier's `game_canonical` is a free-form English name ("Apex
 * Legends", "Street Fighter 6") and Twitch's category catalog is keyed by its
 * own spelling ("Apex Legends", "Street Fighter 6", but also "VALORANT" vs
 * "Valorant", "Counter-Strike" vs "Counter Strike 2"). Helix `/games?name=`
 * matches case-insensitively but otherwise verbatim, so the second pass runs
 * `/search/categories` and accepts a hit only when the two names fold to the
 * same string — never the fuzzy top result on its own, which would hang
 * "Apex Legends: Mobile" art on the desktop game or a random "Fishing" title
 * on フィッシング.
 */

export interface CategoryCandidate {
  id: string;
  name: string;
  box_art_url: string;
}

/**
 * Fold a game name for comparison: Unicode-compatibility normalize (full-width
 * ASCII → ASCII, ligatures apart), lower-case, drop everything that is not a
 * letter or digit. "Street Fighter 6" / "STREET FIGHTER 6" / "Street-Fighter
 * 6" all become `streetfighter6`; "ストリートファイター6" stays distinct.
 */
export function foldGameName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * The search hit that is the same game as `label`, or null. Exact fold match
 * only; when Twitch returns several (a base game and a re-release sharing a
 * folded name is rare but possible) the first, which Twitch ranks highest,
 * wins.
 */
export function pickCategoryMatch<T extends CategoryCandidate>(
  label: string,
  hits: readonly T[],
): T | null {
  const want = foldGameName(label);
  if (!want) return null;
  return hits.find((h) => foldGameName(h.name) === want) ?? null;
}

/**
 * Twitch hands back a template like
 * `https://static-cdn.jtvnw.net/ttv-boxart/511224-{width}x{height}.jpg`; an
 * empty string means the category has no art (Twitch's own placeholder
 * would render otherwise). Store null for those so the page falls back to
 * its own mosaic rather than Twitch's grey box.
 */
export function normalizeBoxArtTemplate(url: string | null | undefined): string | null {
  if (!url) return null;
  let trimmed = url.trim();
  // Twitch's "no art" placeholder lives under ttv-static; real art under ttv-boxart.
  if (trimmed.includes('/ttv-static/')) return null;
  // `/games` hands back the `{width}x{height}` template; `/search/categories`
  // hands back the same asset at a fixed 52×72. Re-open the size so both
  // store the template the page fills at render time.
  if (!trimmed.includes('{width}')) {
    trimmed = trimmed.replace(/-\d+x\d+\.(jpg|jpeg|png|webp)$/i, '-{width}x{height}.$1');
  }
  if (!trimmed.includes('{width}') || !trimmed.includes('{height}')) return null;
  return trimmed;
}
