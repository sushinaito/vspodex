import { toPublicPathname } from '@/lib/public-path';

export type ConsoleNavKey =
  | 'home'
  | 'streams'
  | 'channels'
  | 'clips'
  | 'subtitles'
  | 'following'
  | 'playlist'
  | 'notes'
  | 'history'
  | 'music'
  | 'songs'
  | 'search'
  | 'category'
  | 'settings'
  | 'updates'
  | 'events';

/**
 * Map a URL/pathname to a sidebar nav key, or null if the route isn't part
 * of the Console shell. Shared by persistent nav and route-scoped chrome
 * like the sidebar music player so non-console routes do not grow one-off
 * exclusion lists.
 */
export function pathToActive(pathname: string | null | undefined): ConsoleNavKey | null {
  const path = normalizePathname(pathname);
  if (path === '/') return 'home';
  // `/streams`, `/streams/live`, `/streams/upcoming` — the unified browse
  // page (successor of `/filter/*`, `/category?game=` and the channel
  // archive; those 308 here from middleware). Deliberately NO sidebar item
  // (owner decision 2026-09-14: it read as a duplicate of Home, whose feed
  // already shows live / upcoming / recent). Like `/category` and `/search`,
  // the key is one no NavItem owns: the rail renders, nothing lights up —
  // in particular an archive reached from a category chip must not
  // highlight "Live".
  if (path === '/streams' || path.startsWith('/streams/')) return 'streams';
  if (path.startsWith('/channels') || path.startsWith('/channel/')) return 'channels';
  if (path.startsWith('/favorites')) return 'following';
  if (path.startsWith('/playlist')) return 'playlist';
  if (path.startsWith('/notes')) return 'notes';
  if (path.startsWith('/history')) return 'history';
  // `/songs` (cover catalog) is checked before `/music` so it gets its own
  // key instead of falling under the BGM-player route. `/songs`, `/search`
  // and `/category` have no dedicated sidebar item — they map to keys that no
  // NavItem owns, so the rail renders (and the BGM player keeps playing on
  // navigation, gated by isConsoleRoute) without spuriously highlighting an
  // unrelated nav entry.
  // Reached from the icon beside Feedback in the rail foot, not a NavItem.
  if (path === '/updates') return 'updates';
  // News & events (`/events`).
  if (path === '/events') return 'events';
  if (path === '/subtitles') return 'subtitles';
  if (path.startsWith('/clips')) return 'clips';
  if (path.startsWith('/songs')) return 'songs';
  if (path.startsWith('/music')) return 'music';
  if (path.startsWith('/search')) return 'search';
  if (path.startsWith('/category')) return 'category';
  if (path.startsWith('/settings') || path.startsWith('/profile')) return 'settings';
  return null;
}

export function isConsoleRoute(pathname: string | null | undefined): boolean {
  return pathToActive(pathname) !== null;
}

function normalizePathname(pathname: string | null | undefined): string {
  // Strips the internal `/[locale]` segment as well as the query/hash, so this
  // matches the same way during a server prerender (where `usePathname()`
  // reports the rewritten path) as in the browser. See lib/public-path.ts.
  return toPublicPathname(pathname);
}
