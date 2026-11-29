/**
 * Regional CDN rules for the TEMP-UNCACHE (`force-dynamic`) public pages.
 *
 * Set in `next.config.mjs` `headers()`, never middleware: a middleware
 * `Vercel-CDN-Cache-Control` was stripped before the CDN's cacheability
 * decision (prod 2026-09-02, every repeat `MISS`). Config-level headers
 * land. CDN reads/writes are free; ISR write units are not touched because
 * these routes are force-dynamic.
 *
 * These pages render the same HTML for every visitor. Favorites, clip
 * hearts/blocklists, and account chrome hydrate on the client
 * (`FavoritesProvider`, `getUserClipStateAction`). An earlier header
 * version cached signed-in channel HTML that still called `getSession()`
 * during render and leaked one viewer's hearts for 60s + 300s SWR. That
 * render path is gone; do not put `getSession()` / `getRequestLocale()` /
 * `cookies()` back on these routes, and do not add `Vary: Cookie` (that
 * would fragment the cache per cookie jar). Locale comes from the
 * `[locale]` segment via `localeFromParams`.
 *
 * `missing` here is only for *filter twins* (query params, `ts-branch` on
 * `/`). Signed-in requests share the anonymous object. Leave `/watch`,
 * `/clips`, `/music`, and `app/(account)/*` off this list — they still
 * read the session on the server.
 *
 * A first visit has no `ts-locale` yet. The Cloudflare response cache
 * (`cloudflare/response-cache.mjs`) negotiates it with middleware's function,
 * serves the entry a returning visitor with that cookie gets, and stamps the
 * cookie itself. Explicit published locale URLs never stamp a cookie; their
 * locale variants key separately via the middleware rewrite
 * onto `/[locale]/…`.
 */

export const TEMP_UNCACHE_CDN_CACHE_CONTROL =
  'public, s-maxage=60, stale-while-revalidate=300';

export const TEMP_UNCACHE_CHAT_SHELL_CACHE_CONTROL =
  'public, s-maxage=3600, stale-while-revalidate=86400';

/**
 * Public HTML families that may share a CDN object with a signed-in Cookie.
 * Query/cookie `missing` entries are filter twins, not auth.
 *
 * `hasQuery` pins a rule to one exact query value (`?range=3d`) — a filter
 * twin that is itself a first-class destination and deserves a CDN object
 * of its own. Next applies `has` and `missing` together, so such a rule
 * still lists every OTHER facet param under `missingQuery`.
 *
 * @type {ReadonlyArray<{
 *   source: string,
 *   hasQuery?: readonly { key: string, value: string }[],
 *   missingQuery?: readonly string[],
 *   missingCookies?: readonly string[],
 *   cacheControl?: string,
 * }>}
 */
/**
 * Every facet `/streams` (the Past tab) parses plus the numbered pager's
 * `page`; any of them is a filtered twin that renders per request. Shared by
 * the negotiated and the `/:locale/streams` rules so the two cannot drift.
 */
const STREAMS_PAST_TWIN_QUERY = Object.freeze([
  'range',
  'year',
  'from',
  'to',
  'game',
  'platform',
  'branch',
  'member',
  'dur',
  'flag',
  'sort',
  'page',
]);
/** Upcoming uses numbered pages; old cursor URLs redirect without caching. */
const STREAMS_UPCOMING_TWIN_QUERY = Object.freeze(['game', 'platform', 'branch', 'member', 'cursor', 'page']);

export const TEMP_UNCACHE_CDN_ROUTES = Object.freeze([
  // Exact entry families only. Music remains personalized on the server.
  { source: '/:locale(zh-Hant|ja|en)', missingQuery: ['branch', 'game', 'filter'], missingCookies: ['ts-branch'], cacheControl: 'public, s-maxage=60' },
  { source: '/:locale(zh-Hant|ja|en)/channels' },
  // Published-language channel profiles (owner, 2026-10-11): the same page
  // file as the negotiated `/channel/:slug` rule below, keyed by the URL's
  // locale. Sub-pages and zh-Hans are not published languages.
  { source: '/:locale(zh-Hant|ja|en)/channel/:slug' },
  // Admin-edited release notes; publishing also revalidates the data tag.
  { source: '/:locale(zh-Hant|zh-Hans|ja|en)/updates' },
  // News & events: session-free; lib/news/server.ts reads at most once a minute per isolate.
  { source: '/:locale(zh-Hant|zh-Hans|ja|en)/events' },
  { source: '/:locale(zh-Hant|ja|en)/category', missingQuery: ['game'] },
  // Explicit browse links use all four route locales, including Live and
  // recent. Mirror negotiated guards without adding sitemap entry paths.
  { source: '/:locale(zh-Hant|zh-Hans|ja|en)/streams', missingQuery: STREAMS_PAST_TWIN_QUERY },
  { source: '/:locale(zh-Hant|zh-Hans|ja|en)/streams/upcoming', missingQuery: STREAMS_UPCOMING_TWIN_QUERY },
  { source: '/:locale(zh-Hant|zh-Hans|ja|en)/streams/live', missingQuery: ['game', 'platform', 'branch', 'member'] },
  { source: '/:locale(zh-Hant|zh-Hans|ja|en)/streams', hasQuery: [{ key: 'range', value: '3d' }], missingQuery: STREAMS_PAST_TWIN_QUERY.filter((key) => key !== 'range') },
  // `ts-branch` rewrites `/` onto the `?branch=` twin with no query in the
  // visible URL, so the query guard alone would let that twin be stored.
  {
    source: '/',
    // Keep the same fill cadence, but a returning viewer must not receive
    // a five-minute-old feed while its replacement renders in background.
    cacheControl: 'public, s-maxage=60',
    missingQuery: ['branch', 'game', 'filter'],
    missingCookies: ['ts-branch'],
  },
  // The unified browse page. Each status segment is a distinct family with
  // its own facet vocabulary (see `streamsFacetSpec`); any facet param means
  // a filtered twin that renders per request, so only the bare default view
  // of each tab is stored. `/streams` (Past) also carries the numbered
  // pager's `page`. `/streams/past` is an alias the page accepts but never
  // links to, so it is deliberately not a rule of its own.
  {
    source: '/streams',
    missingQuery: STREAMS_PAST_TWIN_QUERY,
  },
  // The "recently ended" view — successor to the bare `/filter/recent`,
  // which had its own CDN object. `/streams?range=3d` is what the home
  // feed's "see all recent" link, the `/?filter=recent` redirect and the
  // `/filter/recent` 308 all land on, so without a rule of its own every
  // click became a serverless render where it used to be a CDN HIT. Only
  // the exact `range=3d` twin with no other facet is stored.
  {
    source: '/streams',
    hasQuery: [{ key: 'range', value: '3d' }],
    missingQuery: STREAMS_PAST_TWIN_QUERY.filter((key) => key !== 'range'),
  },
  {
    source: '/streams/live',
    missingQuery: ['game', 'platform', 'branch', 'member'],
  },
  {
    source: '/streams/upcoming',
    missingQuery: STREAMS_UPCOMING_TWIN_QUERY,
  },
  // `game` confines the entry to the directory; faceted archive twins stay
  // per-request.
  { source: '/category', missingQuery: ['game'] },
  { source: '/subtitles', missingQuery: ['type', 'range', 'year', 'from', 'to', 'member', 'dur', 'sort', 'page'] },
  { source: '/channels' },
  { source: '/updates' },
  { source: '/events' },
  {
    source: '/channels/chat',
    cacheControl: TEMP_UNCACHE_CHAT_SHELL_CACHE_CONTROL,
  },
  {
    source: '/channels/chat/:slug',
    cacheControl: TEMP_UNCACHE_CHAT_SHELL_CACHE_CONTROL,
  },
  { source: '/channel/:slug' },
  { source: '/channel/:slug/playlists' },
  { source: '/songs/:id' },
]);

/** Paths that still bake session into the server HTML — must stay off the list. */
export const TEMP_UNCACHE_CDN_EXCLUDED_SOURCES = Object.freeze([
  '/watch/:platform/:videoId',
  '/clips',
  '/clips/channel/:channelId',
  '/music',
  '/favorites',
  '/settings',
  '/history',
  '/notes',
]);

export function buildTempUncacheCdnHeaders() {
  return TEMP_UNCACHE_CDN_ROUTES.map((route) => ({
    source: route.source,
    ...(route.hasQuery && route.hasQuery.length > 0
      ? { has: route.hasQuery.map(({ key, value }) => ({ type: 'query', key, value })) }
      : {}),
    missing: [
      ...(route.missingQuery ?? []).map((key) => ({ type: 'query', key })),
      ...(route.missingCookies ?? []).map((key) => ({ type: 'cookie', key })),
    ],
    headers: [
      {
        key: 'Vercel-CDN-Cache-Control',
        value: route.cacheControl ?? TEMP_UNCACHE_CDN_CACHE_CONTROL,
      },
    ],
  }));
}
