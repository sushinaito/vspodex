/**
 * Which paths are the public, CDN-cacheable routes under `app/[locale]/`.
 *
 * Pure functions, kept out of `middleware.ts` so they can be unit-tested —
 * the middleware itself only runs inside Next's request pipeline.
 *
 * An explicit allowlist rather than "everything except the account routes": a
 * new route added under `app/(account)/` must never start being rewritten (and
 * therefore cached) just because nobody remembered to exclude it. Getting this
 * wrong in the permissive direction serves one visitor's personalised page to
 * everyone, so the failure mode has to be "not cached", never "wrongly shared".
 *
 * Adding a route under `app/[locale]/` means adding it here too, or it 404s.
 *
 * Matching is per path SEGMENT: `/feed` covers `/feed` and `/feed/...`, never
 * `/feed.xml`. The earlier `startsWith` match swallowed the RSS feed route
 * (`app/feed.xml/route.ts`) into the locale tree, where nothing lives, so the
 * feed every page advertises was a 404 for weeks.
 */
const PUBLIC_PREFIXES = [
  '/watch/',
  '/live/external/',
  '/channel/',
  '/channels',
  // Dynamic twin of the static home feed (see FILTERED_TWINS below). Direct
  // hits are rare — middleware normally rewrites `/?branch=…` here — but a
  // hand-typed /feed still has to land on the [locale] tree, not 404.
  '/feed',
  '/clips',
  '/subtitles',
  '/category',
  // `/streams`, `/streams/live`, `/streams/upcoming` — the unified browse
  // page (optional catch-all `app/[locale]/streams/[[...status]]`). It
  // replaced `/filter/*`, `/category?game=` and `/channel/[slug]/archive`;
  // those legacy URLs 308 here via `legacyStreamsRedirect` below.
  '/streams',
  '/music',
  '/songs',
  '/search',
  '/privacy',
  '/terms',
  '/updates',
  '/events',
] as const;

export function isPublicPath(pathname: string): boolean {
  if (pathname === '/') return true;
  return PUBLIC_PREFIXES.some((p) => {
    const base = p.endsWith('/') ? p.slice(0, -1) : p;
    return pathname === base || pathname.startsWith(`${base}/`);
  });
}

/**
 * Static pages cannot read `searchParams` — under `force-static` they come
 * back EMPTY, which would silently blank a filter instead of failing. So the
 * default view of these routes prerenders (and the CDN serves it), while any
 * request carrying one of the listed filter params is rewritten onto a
 * dynamic twin route that renders the same body per-request. The visible URL
 * never changes, so filter links stay shareable.
 *
 * Exact-path keys only: the twin itself (`/feed`) must never be re-rewritten.
 */
export const FILTERED_TWINS: Record<string, { params: readonly string[]; twin: string }> = {
  '/': { params: ['branch', 'game'], twin: '/feed' },
};

export function filteredTwinFor(pathname: string, search: URLSearchParams): string | null {
  const entry = FILTERED_TWINS[pathname];
  if (!entry) return null;
  return entry.params.some((p) => search.has(p)) ? entry.twin : null;
}

/** Channel slugs are `[a-z0-9-]` by construction (see seed-vspo); anything
 *  else in the `/channel/<slug>/archive` slot is junk, not a member. Mirrors
 *  the member-list validation in `lib/streams/archive-filters.ts`. */
const CHANNEL_SLUG = /^[a-z0-9-]{1,64}$/;

const LEGACY_FILTER = /^\/filter\/(live|upcoming|recent)\/?$/;
/** All supported route locales, including non-sitemap zh-Hans bookmarks. */
const LOCALE_PREFIX = /^\/(zh-Hant|zh-Hans|ja|en)(?=\/|$)/;
const LEGACY_CHANNEL_ARCHIVE = /^\/channel\/([^/]+)\/archive\/?$/;

/**
 * Rows per page on the retired pages and on `/streams`. A bookmarked
 * `?page=3` named rows 49–72 on `/category` (24/page) and 41–60 on the
 * channel archive (20/page); forwarded untouched it would open rows 73–108
 * on `/streams` (36/page). `rescalePage` moves it to the page that holds
 * the old page's first row, so the bookmark keeps opening (roughly) what
 * it did. Kept here rather than imported from the page: page files may
 * only export what Next expects, and the middleware bundle should stay
 * small.
 */
const LEGACY_CATEGORY_PAGE_SIZE = 24;
const LEGACY_CHANNEL_ARCHIVE_PAGE_SIZE = 20;
const STREAMS_PAGE_SIZE = 36;

function rescalePage(params: URLSearchParams, fromSize: number): void {
  const raw = params.get('page');
  params.delete('page');
  if (raw === null) return;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 1) return;
  const firstRow = (n - 1) * fromSize + 1;
  const page = Math.ceil(firstRow / STREAMS_PAGE_SIZE);
  if (page > 1) params.set('page', String(page));
}

function withQuery(pathname: string, params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

/**
 * The 308 target for a legacy stream-browse URL, or `null` when the request
 * is not one. Always a RELATIVE path (+ query) — never an absolute URL, never
 * a foreign host — so the middleware resolves it against the request origin.
 *
 * Three page families collapsed into `/streams` (status segment + shared
 * filter bar); their bookmarks, external links, cached 308s and search-engine
 * entries keep resolving:
 *
 *   - `/filter/live?Q`      → `/streams/live?Q`
 *   - `/filter/upcoming?Q`  → `/streams/upcoming?Q`
 *   - `/filter/recent?Q`    → `/streams?range=3d&Q` — "ended in the last 72h"
 *                             becomes the `3d` window of the Past tab; the
 *                             cursor pager is gone, so `cursor` is dropped,
 *                             and any `range` already present is overridden.
 *   - `/category?game=X&Q`  → `/streams?game=X&Q` — a bare `/category` (no
 *                             game, or an empty one, matching `readGameParam`)
 *                             is still the category directory and stays put.
 *   - `/channel/<slug>/archive?Q` → `/streams?member=<slug>&Q` — the path
 *                             owns the member; ignored member/branch/game params
 *                             cannot widen or contradict that identity.
 *                             A slug outside `[a-z0-9-]{1,64}`
 *                             is not redirected (it would only 404 either way).
 *
 * Except for ignored recent-feed facets and channel identity overrides, other
 * params are carried across untouched; the unified page parses the
 * same vocabulary (`parseArchiveFilters`), so `?branch=jp&game=apex` keeps
 * meaning what it did.
 *
 * A published language prefix survives: `/en/filter/upcoming` was a sitemap
 * entry (`getLocalizedEntry`), so `/<locale>/<legacy>?Q` becomes
 * `/<locale>/<target>?Q` for all four supported route locales
 * (whole segment; sitemap discovery remains unchanged). Stripped once, never
 * recursively, so `/en/ja/filter/live` stays the 404 it always was.
 */
export function legacyStreamsRedirect(pathname: string, search: URLSearchParams): string | null {
  const prefixed = LOCALE_PREFIX.exec(pathname);
  if (prefixed) {
    const target = legacyStreamsTarget(pathname.slice(prefixed[0].length) || '/', search);
    return target === null ? null : `/${prefixed[1]}${target}`;
  }
  return legacyStreamsTarget(pathname, search);
}

function legacyStreamsTarget(pathname: string, search: URLSearchParams): string | null {
  if (pathname === '/streams/past' || pathname === '/streams/past/') {
    return withQuery('/streams', new URLSearchParams(search));
  }
  const filter = LEGACY_FILTER.exec(pathname);
  if (filter) {
    const type = filter[1];
    if (type === 'recent') {
      // `range` leads the query so the redirect target reads as the Past tab
      // with a window, whatever order the legacy link carried its params in.
      const params = new URLSearchParams([['range', '3d']]);
      // These fields were ignored by the old feed. In the new archive they
      // would override the 72-hour window or introduce unintended narrowing.
      const ignored = ['range', 'cursor', 'year', 'from', 'to', 'dur', 'flag', 'sort', 'page', 'member'];
      for (const [key, value] of search) {
        if (ignored.includes(key)) continue;
        params.append(key, value);
      }
      return withQuery('/streams', params);
    }
    const params = new URLSearchParams(search);
    // These became meaningful only on the unified page. Legacy feeds never
    // filtered members or accepted numbered pages.
    params.delete('member');
    params.delete('page');
    return withQuery(`/streams/${type}`, params);
  }

  if (pathname === '/category' || pathname === '/category/') {
    const game = search.get('game');
    if (!game || game.trim().length === 0) return null;
    const params = new URLSearchParams(search);
    rescalePage(params, LEGACY_CATEGORY_PAGE_SIZE);
    return withQuery('/streams', params);
  }

  const archive = LEGACY_CHANNEL_ARCHIVE.exec(pathname);
  if (archive) {
    const slug = archive[1] ?? '';
    if (!CHANNEL_SLUG.test(slug)) return null;
    const params = new URLSearchParams(search);
    // The retired page was one channel regardless of a stray member/branch/game
    // param. Merging members would widen that identity with an OR predicate,
    // and a long list could push the actual channel past the parser's cap.
    params.set('member', slug);
    params.delete('branch');
    params.delete('game');
    rescalePage(params, LEGACY_CHANNEL_ARCHIVE_PAGE_SIZE);
    return withQuery('/streams', params);
  }

  return null;
}

/** Explicit browse URLs own their locale even when it differs from cookies.
 * This is a navigation exception, not a sitemap entry expansion. */
export function isLocalizedStreamsPath(pathname: string): boolean {
  return /^\/(zh-Hant|zh-Hans|ja|en)\/streams(?:\/(?:live|upcoming))?$/.test(pathname);
}

/**
 * Explicit-locale release notes (`/ja/updates`). The page reads no session or
 * cookie, so like the streams tabs it must not stamp `ts-locale`: a Set-Cookie
 * makes the Worker response cache refuse it. Not an SEO entry path (that list
 * also drives the sitemap and robots).
 */
export function isLocalizedUpdatesPath(pathname: string): boolean {
  return /^\/(zh-Hant|zh-Hans|ja|en)\/updates$/.test(pathname);
}

/**
 * Explicit-locale news & events (`/ja/events`). Session-free like
 * `/ja/updates`, so it must not stamp `ts-locale` or refresh Auth either.
 */
export function isLocalizedEventsPath(pathname: string): boolean {
  return /^\/(zh-Hant|zh-Hans|ja|en)\/events$/.test(pathname);
}

const RETIRED_CAMPAIGN = /^(?:\/(zh-Hant|zh-Hans|ja|en))?\/events\/cr-cup-apex-11(?:\/watch)?\/?$/;

/**
 * Permanent 308 target for the retired CR Cup Apex #11 hub and POV routes
 * (closed 2026-10-08), or `null` for any other path. Preserves explicit
 * locale prefixes and drops obsolete query parameters (e.g. `?team=`) so
 * redirected hits land on the cacheable `/events` entry.
 */
export function retiredCampaignRedirect(pathname: string): string | null {
  const match = RETIRED_CAMPAIGN.exec(pathname);
  if (!match) return null;
  return match[1] ? `/${match[1]}/events` : '/events';
}
