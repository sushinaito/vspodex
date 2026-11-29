/**
 * Public list of game-filter slugs the UI knows about. Lives in its own
 * file (not in `queries.ts`) so client components like `<FeedFilters>` can
 * import the constant without dragging the Drizzle / `postgres` driver into
 * the client bundle — that breaks the webpack build with
 * `Module not found: Can't resolve 'net'/'tls'/...`.
 */
export const GAME_FILTERS = [
  { slug: 'apex',         label: 'Apex Legends' },
  { slug: 'valorant',     label: 'VALORANT' },
  { slug: 'splatoon',     label: 'Splatoon' },
  { slug: 'sf6',          label: 'Street Fighter 6' },
  { slug: 'minecraft',    label: 'Minecraft' },
  { slug: 'rainbow-six',  label: 'Rainbow Six' },
  { slug: 'mahjong',      label: '麻雀' },
  { slug: 'karaoke',      label: '歌枠' },
] as const;

type GameFilterSlug = (typeof GAME_FILTERS)[number]['slug'];

export function isGameFilterSlug(s: string | null | undefined): s is GameFilterSlug {
  if (!s) return false;
  return GAME_FILTERS.some((g) => g.slug === s);
}

/**
 * Curated label for one of the UI filter slugs. Returns null when the slug
 * isn't one we filter on — callers should fall back to the LLM's free-form
 * `gameCanonical` string in that case (e.g. "Stardew Valley") or render nothing.
 */
export function getGameFilterLabel(slug: string | null | undefined): string | null {
  if (!slug) return null;
  return GAME_FILTERS.find((g) => g.slug === slug)?.label ?? null;
}

/**
 * Parse the `branch` query param into 'JP' | 'EN' | null. Lives here (not
 * alongside `<FeedFilters>`) because that component is `'use client'` —
 * exporting plain helpers from a client module turns them into client
 * references, and server pages calling them throw at runtime with
 * `Attempted to call readBranchParam() from the server but readBranchParam
 * is on the client`.
 */
export function readBranchParam(value: string | string[] | undefined): 'JP' | 'EN' | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  const v = raw.toUpperCase();
  return v === 'JP' || v === 'EN' ? v : null;
}

/**
 * Read the `game` query param. Accepts any non-empty string — the feed query
 * OR-matches it against topic_slug / gameCanonical / title hashtag, so a chip
 * label like "Stardew Valley" or "ぶいすぽ激ロー" filters the same way the
 * curated slugs ("apex") do. `isGameFilterSlug` still exists for callers that
 * specifically need to check membership in the curated taxonomy.
 */
export function readGameParam(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface FeedHrefParams {
  branch: 'JP' | 'EN' | null;
  game: string | null;
}

/** Build a feed URL preserving optional branch/game params. The view
 *  preference now lives in a cookie (see `view-provider.tsx`) so it's no
 *  longer threaded through URLs. */
export function buildFeedHref(base: string, { branch, game }: FeedHrefParams): string {
  const [pathname = base, search = ''] = base.split('?');
  const params = new URLSearchParams(search);
  if (branch) params.set('branch', branch.toLowerCase());
  else params.delete('branch');
  if (game) params.set('game', game);
  else params.delete('game');
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

/**
 * Home-feed URL with the branch filter explicitly OFF. A bare `/` is not
 * enough: a saved branch preference (`lib/preferences/branch-pref.ts`) is
 * applied by middleware to any `/` without an explicit `?branch=`, so linking
 * to `/` from a branch-filtered view lands right back on it. `branch=all`
 * counts as explicit (so middleware leaves it alone) and `readBranchParam`
 * reads it as "no filter".
 */
export function buildAllBranchesHref(game: string | null): string {
  const params = new URLSearchParams({ branch: 'all' });
  if (game) params.set('game', game);
  return `/?${params.toString()}`;
}

/**
 * Where a branch "clear" goes. `/?branch=all` is only needed when a saved
 * branch preference would otherwise re-apply on `/`; it always renders the
 * dynamic `/feed` twin uncached. Without a saved preference the branch came
 * from the URL, and the plain home (a static CDN hit) already clears it.
 */
export function clearBranchHref(game: string | null, hasSavedBranch: boolean): string {
  return hasSavedBranch ? buildAllBranchesHref(game) : buildFeedHref('/', { branch: null, game });
}
