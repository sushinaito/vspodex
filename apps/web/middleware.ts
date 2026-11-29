import { NextResponse, type NextRequest, type NextResponse as NextResponseType } from 'next/server';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  parseLocale,
  pickBestLocale,
  type Locale,
} from './lib/i18n';
import { BRANCH_COOKIE, branchOverrideFor } from './lib/preferences/branch-pref';
// Pure, unit-tested path rules — see lib/public-paths.ts for why matching is
// per segment (the old startsWith swallowed /feed.xml).
import {
  FILTERED_TWINS,
  filteredTwinFor,
  isPublicPath,
  retiredCampaignRedirect,
  isLocalizedEventsPath,
  isLocalizedStreamsPath,
  isLocalizedUpdatesPath,
  legacyStreamsRedirect,
} from './lib/public-paths';
import { updateSession } from './lib/supabase/middleware';
import { webQuotaSavingsEnabled } from './lib/quota-savings';
import { canonicalDomainRedirect } from './lib/canonical-domain';
import { getLocalizedChannel, getLocalizedEntry } from './lib/seo-entry-routes.mjs';

/**
 * Anonymous traffic skips the Supabase auth round-trip entirely. The session
 * cookie that `@supabase/ssr` sets is named `sb-<project-ref>-auth-token` (or
 * a numbered chunk: `…auth-token.0`, `…auth-token.1`). When none is present
 * the user can't have a session, so there's nothing to refresh.
 */
function hasSupabaseAuthCookie(request: NextRequest): boolean {
  for (const c of request.cookies.getAll()) {
    if (c.name.startsWith('sb-') && c.name.includes('auth-token')) return true;
  }
  return false;
}

/**
 * The saved default branch, applied to the home feed only.
 *
 * The JP/EN control used to live in the feed's top strip; it is now a
 * preference in /settings, stored in a cookie (see
 * `lib/preferences/branch-pref.ts`). The home feed itself cannot read it —
 * it is `force-static` and CDN-cached, shared by every visitor — so the
 * preference is applied HERE, by routing the request onto the same dynamic
 * twin that `/?branch=jp` already uses. The visible URL stays `/`.
 *
 * Two properties this must keep:
 *
 *   - **No cookie means no rewrite.** The default view has to stay a plain
 *     CDN hit, or the highest-traffic route on the site starts costing a
 *     function invocation per visitor for a preference almost nobody sets.
 *   - **An explicit `?branch=` wins.** A shared link filters the way its
 *     author meant it to, whatever the recipient's saved preference is.
 *
 * Scoped to `/` on purpose. Other routes own their filters explicitly.
 */
function homeBranchOverride(request: NextRequest, pathname: string): string | null {
  return branchOverrideFor({
    pathname,
    hasExplicitBranch: request.nextUrl.searchParams.has('branch'),
    cookie: request.cookies.get(BRANCH_COOKIE)?.value,
  });
}

/**
 * Resolve the locale the way `lib/i18n-server.ts` does for anonymous visitors:
 * explicit cookie choice first, then the browser's `Accept-Language`.
 *
 * The one precedence step this cannot reproduce is a signed-in user's saved
 * `uiLanguage` from the database — middleware has no DB access. In practice
 * that costs nothing, because saving a language in /settings writes the cookie
 * too, and this function's own stamping means a returning visitor always has
 * one.
 */
function resolveLocale(request: NextRequest): Locale {
  return (
    parseLocale(request.cookies.get(LOCALE_COOKIE)?.value)
    ?? pickBestLocale(request.headers.get('accept-language'))
  );
}

/**
 * On the first request from a visitor (no `ts-locale` cookie set yet), stamp the
 * negotiated locale on the outgoing response. Subsequent requests are no-ops —
 * the existing cookie is never overwritten, so an explicit user choice from
 * `/settings` persists.
 */
function maybeStampLocaleCookie(
  request: NextRequest,
  response: NextResponseType,
  locale: Locale,
): void {
  if (request.cookies.has(LOCALE_COOKIE)) return;
  response.cookies.set(LOCALE_COOKIE, locale, {
    path: '/',
    maxAge: LOCALE_COOKIE_MAX_AGE,
    sameSite: 'lax',
  });
}

/*
 * NOTE on CDN caching: the `Vercel-CDN-Cache-Control` header for the
 * TEMP-UNCACHE families lives in `next.config.mjs` `headers()`, NOT here. A
 * first attempt set it in this middleware on the rewrite response; the header
 * was stripped and the CDN never cached (verified on prod 2026-09-02 — repeat
 * requests stayed `x-vercel-cache: MISS`). Middleware-mutated response
 * headers evidently don't participate in Vercel's cacheability decision,
 * while config-level headers do. Do not move it back here.
 */

export async function middleware(request: NextRequest) {
  const canonical = canonicalDomainRedirect(
    request.url,
    request.method,
    process.env.VSPODEX_DOMAIN_REDIRECTS === '1',
  );
  if (canonical) return NextResponse.redirect(canonical, 308);

  const { pathname } = request.nextUrl;
  // The dedicated OAuth consent handler owns its ordinary-session verification
  // and checks OFF before any provider work. Avoid a duplicate shared refresh.
  if (pathname === '/auth/reviewer-consent' && (request.method === 'GET' || request.method === 'POST')) {
    return NextResponse.next();
  }
  // Both explicit-locale watch image files use the same public thumbnail-only
  // renderer. They consume no session or locale preference. Stamping a locale
  // cookie here prevents the first crawler's PNG from entering the shared
  // Cloudflare cache; refreshing Auth is unnecessary for this public asset.
  // Keep this aligned with cloudflare/response-cache.mjs's narrow image scope.
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    /^\/(zh-Hant|zh-Hans|en|ja)\/watch\/(youtube|twitch)\/[^/]{1,128}\/(opengraph-image|twitter-image)$/.test(pathname)
  ) {
    return NextResponse.next();
  }

  // Public RSS feed and per-channel iCalendar subscriptions consume no session
  // and must never receive a Set-Cookie (which prevents response-cache.mjs from
  // storing the response) or trigger a Supabase Auth round-trip. Unprefixed
  // `/channel/<slug>/schedule.ics` still rewrites onto `app/[locale]/` so the
  // route handler resolves without a locale cookie stamp.
  if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/feed.xml') {
    return NextResponse.next();
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    const unprefixedIcs = /^\/channel\/([a-z0-9-]{1,64})\/schedule\.ics$/.exec(pathname);
    if (unprefixedIcs) {
      const url = request.nextUrl.clone();
      url.pathname = `/${DEFAULT_LOCALE}/channel/${unprefixedIcs[1]}/schedule.ics`;
      return NextResponse.rewrite(url);
    }
    if (/^\/(?:zh-Hant|zh-Hans|ja|en)\/channel\/[a-z0-9-]{1,64}\/schedule\.ics$/.test(pathname)) {
      return NextResponse.next();
    }
  }

  // These GET handlers expose only public stream data and own their CDN
  // headers. Refreshing Auth on every 15s/30s poll adds a network round-trip
  // for signed-in viewers; stamping a locale cookie also prevents caching.
  // Keep this exact and GET-only: neighboring routes and writes may need auth.
  if (
    request.method === 'GET' &&
    (/^\/api\/youtube\/comments\/[^/]+$/.test(pathname) ||
      /^\/api\/stream\/(?:youtube|twitch)\/[^/]+\/(?:snapshot|highlights)$/.test(pathname) ||
      // Live collaborator snapshot polled on /watch (edge-cached 60s).
      /^\/api\/streams\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/collaborators$/i.test(pathname) ||
      // Public live roster/guest lists, vocabulary indexes, and subtitle queue.
      pathname === '/api/streams/live' ||
      pathname === '/api/streams/live-guests' ||
      pathname === '/api/channels/index' ||
      pathname === '/api/songs/index' ||
      pathname === '/api/subtitles/queue' ||
      // Newest published release date for the sidebar dot.
      pathname === '/api/updates/latest' ||
      // Approved external streamers' public live snapshot (CR Cup POV
      // discovery). Edge-cached in cloudflare/response-cache.mjs; a cookie or
      // Auth refresh here would keep every read out of that cache.
      /^\/api\/external-live\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/(?:youtube|twitch)$/i.test(pathname) ||
      // Search typeahead, palette and the category vocabulary read no session.
      // The index is edge-cached for an hour, which a Set-Cookie would prevent.
      pathname === '/api/search' ||
      pathname === '/api/command-palette/search' ||
      pathname === '/api/categories/index' ||
      (webQuotaSavingsEnabled() && /^\/api\/subtitles\/(?:youtube|twitch)\/[^/]+$/.test(pathname)))
  ) {
    return NextResponse.next();
  }

  // `/filter/*`, `/category?game=` and `/channel/<slug>/archive` collapsed
  // into `/streams` (unified browse page). Their URLs are in bookmarks, the
  // sitemap crawlers already fetched (`/en/filter/upcoming` was a published
  // language entry) and cached 308s from earlier renames, so they forward
  // permanently — BEFORE the published-language handling and the locale
  // rewrite below, which would otherwise route them onto page files that no
  // longer exist. The target is a relative path from a pure, unit-tested
  // helper (never a foreign host) that keeps a `/<locale>/` prefix where the
  // request had one; the following request stamps the locale cookie as usual.
  const legacyTarget = legacyStreamsRedirect(pathname, request.nextUrl.searchParams);
  if (legacyTarget) {
    return NextResponse.redirect(new URL(legacyTarget, request.url), 308);
  }

  // Next's config `has` matcher reads the last repeated query value, while
  // parseArchiveFilters reads the first. Canonicalize Past's cached range
  // exception before rendering, so ?range=7d&range=3d cannot cache a 7d page.
  // Keep first-value semantics and every other parameter; one redirect only.
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    /^\/(?:zh-Hant\/|zh-Hans\/|ja\/|en\/)?streams\/?$/.test(pathname) &&
    request.nextUrl.searchParams.getAll('range').length > 1
  ) {
    const target = request.nextUrl.clone();
    target.searchParams.set('range', target.searchParams.get('range')!);
    return NextResponse.redirect(target, 308);
  }

  // A published language URL wins over Cookie/Accept-Language. Keep these
  // responses free of Set-Cookie, including a crawler's very first visit.
  // Music still owns its session-sensitive rendering and is NOT CDN-shared.
  if (isLocalizedStreamsPath(pathname)) return NextResponse.next();
  if ((request.method === 'GET' || request.method === 'HEAD') && isLocalizedUpdatesPath(pathname)) {
    return NextResponse.next();
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && isLocalizedEventsPath(pathname)) {
    return NextResponse.next();
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    const retiredCampaign = retiredCampaignRedirect(pathname);
    if (retiredCampaign) {
      return NextResponse.redirect(new URL(retiredCampaign, request.url), 308);
    }
  }
  // Published-language channel profiles render the same session-free page as
  // `/channel/<slug>`. Stamping the negotiated locale here would flip a
  // Japanese search visitor to Chinese on the next unprefixed page, and a
  // Set-Cookie keeps the response out of the per-locale response cache.
  // Writes (server actions) keep the Auth path below.
  if ((request.method === 'GET' || request.method === 'HEAD') && getLocalizedChannel(pathname)) {
    return NextResponse.next();
  }
  // `/events` is a published entry too, but its GET/HEAD already passed
  // through above (isLocalizedEventsPath) and its writes keep the Auth path.
  const entry = getLocalizedEntry(pathname);
  if (entry && entry.path !== '/events') {
    const branchOverride = homeBranchOverride(request, entry.path);
    const twin = filteredTwinFor(entry.path, request.nextUrl.searchParams)
      ?? (branchOverride ? FILTERED_TWINS['/']!.twin : null);
    if (!twin) return NextResponse.next();
    const url = request.nextUrl.clone();
    url.pathname = `/${entry.locale}${twin}`;
    if (branchOverride) url.searchParams.set('branch', branchOverride);
    return NextResponse.rewrite(url);
  }
  const locale = resolveLocale(request);

  // Public routes are rewritten onto the `[locale]` segment they actually live
  // in. The visible URL never changes — `/channels` stays `/channels` — but the
  // CDN now keys its cache on `/en/channels`, so the four language variants are
  // cached separately instead of the page being uncacheable altogether.
  if (isPublicPath(pathname)) {
    const url = request.nextUrl.clone();
    // A saved branch preference routes the home feed onto the same twin an
    // explicit `?branch=` would, then supplies the param the twin reads.
    const branchOverride = homeBranchOverride(request, pathname);
    const twin =
      filteredTwinFor(pathname, request.nextUrl.searchParams)
      ?? (branchOverride ? FILTERED_TWINS['/']!.twin : null);
    const target = twin ?? (pathname === '/' ? '' : pathname);
    url.pathname = `/${locale}${target}`;
    if (branchOverride) url.searchParams.set('branch', branchOverride);
    const response = NextResponse.rewrite(url);
    maybeStampLocaleCookie(request, response, locale);
    return response;
  }

  const response = hasSupabaseAuthCookie(request)
    ? await updateSession(request)
    : NextResponse.next();
  maybeStampLocaleCookie(request, response, locale);
  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static, _next/image
     * - favicon.ico, robots.txt, sitemap.xml
     * - any image-ext file
     * - api/chat/*, api/websub/* — chat endpoints handle their own public or
     *   internal access and caching; WebSub uses HMAC. Neither needs a
     *   Supabase session refresh.
     *
     * `watch/` and `api/stream/` used to be excluded here as well, on the
     * theory that Vercel refuses to cache responses from middleware-matched
     * routes. That is not true (verified 2026-08-21: `/feed.xml` is matched by
     * this pattern and returns `x-vercel-cache: HIT` on repeat requests), and
     * the exclusion actively broke the fix — middleware has to run on
     * `/watch/*` to rewrite it onto the locale segment, or the single
     * highest-traffic page on the site stays uncacheable.
     */
    '/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml|api/chat/|api/websub/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico)$).*)',
  ],
};
