import { TEMP_UNCACHE_CDN_ROUTES, TEMP_UNCACHE_CDN_CACHE_CONTROL } from '../lib/cdn-temp-uncache-headers.mjs';
import { HTML_LIMITED_BOT_UA_RE } from 'next/dist/shared/lib/router/utils/html-bots.js';
import { LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, pickBestLocale } from '../lib/locale-negotiation.mjs';

const LOCALES = new Set(['zh-Hant', 'zh-Hans', 'en', 'ja']);
const SLUG_RE = /^[a-z0-9-]{1,64}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const COMMENTS_CURSOR_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const REVISION_RE = /^[a-f0-9]{32}$/;
const ORIGINAL_CONTROL = 'x-vspodex-original-cache-control';
const CACHE_STATUS = 'x-vspodex-response-cache';
const BYPASS_HEADERS = [
  'authorization', 'rsc', 'next-router-state-tree', 'next-router-prefetch',
  'next-router-segment-prefetch', 'next-url', 'next-action', 'x-nextjs-data',
  'range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range',
];
const SAFE_VARY = new Set(['rsc', 'next-router-state-tree', 'next-router-prefetch',
  'next-router-segment-prefetch', 'next-url', 'accept-encoding']);
const sMaxAge = (value) => Number(value?.match(/(?:^|,)\s*s-maxage=(\d+)(?:\s*,|\s*$)/i)?.[1] ?? 0);
const rules = TEMP_UNCACHE_CDN_ROUTES.map((rule) => ({
  ...rule,
  // The source list is maintained locally, not assembled from a request.
  pattern: new RegExp(`^${rule.source.split('/').map((part) => {
    if (part.startsWith(':locale(')) return part.slice(':locale'.length);
    if (part.startsWith(':')) return '[^/]+';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/')}$`),
  ttl: sMaxAge(rule.cacheControl ?? TEMP_UNCACHE_CDN_CACHE_CONTROL),
  clientQuery: rule.clientQuery?.map(({ key, pattern }) => ({ key, pattern: new RegExp(pattern) })),
}));

/**
 * Next's default HTML-limited bot pattern with its two unbounded `[\w-]+`
 * runs cut to one character. For a yes/no test that is equivalent (a run
 * matches iff its last character does), but Next's form backtracks
 * quadratically: a 32K-character User-Agent cost ~0.9 s of CPU per test, which
 * would otherwise be paid on every cache HIT. Tests diff this against Next.
 */
export const HTML_LIMITED_BOT_LINEAR_RE = new RegExp(
  HTML_LIMITED_BOT_UA_RE.source
    .replace('[\\w-]+-Google', '[\\w-]-Google')
    .replace('Google-[\\w-]+', 'Google-[\\w-]'),
  HTML_LIMITED_BOT_UA_RE.flags,
);

/**
 * Next streams async `generateMetadata` output into the body for browsers but
 * blocks it into `<head>` for HTML-limited bots (Twitterbot, Slackbot, …),
 * chosen from User-Agent — the page's only header-dependent HTML. Same
 * decision and empty-UA rule as Next's app-page runtime
 * (`shouldServeStreamingMetadata`); next.config.mjs sets no `htmlLimitedBots`.
 * A browser document must never answer a link-preview bot.
 */
export function htmlRepresentation(userAgent) {
  return userAgent && HTML_LIMITED_BOT_LINEAR_RE.test(userAgent) ? 'blocking' : 'streaming';
}

function policyFor(request) {
  if (!['GET', 'HEAD'].includes(request.method)) return null;
  if (BYPASS_HEADERS.some((name) => request.headers.has(name))) return null;
  if (['purpose', 'sec-purpose'].some((name) => request.headers.get(name)?.includes('prefetch'))) return null;
  if (/no-cache|no-store/i.test(request.headers.get('cache-control') ?? '')) return null;
  const url = new URL(request.url);
  const cookies = new Map();
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    // A bare `name` still counts as present: Next parses it as a cookie, so
    // treating it as absent could make a malformed jar look like a first visit.
    const separator = part.indexOf('=');
    const key = (separator < 0 ? part : part.slice(0, separator)).trim();
    if (!key) continue;
    const value = separator < 0 ? '' : part.slice(separator + 1).trim();
    // Push in place: copying the array per repeat is quadratic in a jar of
    // thousands of repeated names, paid before every lookup.
    const values = cookies.get(key);
    if (values) values.push(value);
    else cookies.set(key, [value]);
  }
  if (cookies.has('__prerender_bypass') || cookies.has('__next_preview_data')) return null;

  // Twitter re-exports the watch OG renderer: both return the same public PNG.
  // Next gives each file its own bare content-hash query (Turbopack: 16 hex,
  // webpack: 32 hex). The renderer does not read it; the Worker version already
  // isolates builds. Normalize only these audited aliases, never watch HTML or
  // arbitrary query parameters. Keep locale/host/platform/video isolation.
  const image = url.pathname.match(/^\/(zh-Hant|zh-Hans|en|ja)\/watch\/(youtube|twitch)\/[^/]{1,128}\/(opengraph-image|twitter-image)$/);
  if (image && (!url.search || /^\?(?:[a-f0-9]{16}|[a-f0-9]{32})$/.test(url.search))) {
    url.pathname = url.pathname.replace(/\/twitter-image$/, '/opengraph-image');
    url.search = '';
    return { url, locale: image[1], ttl: 600, kind: 'image' };
  }

  // Per-channel iCalendar subscription feed. Locale-independent RFC-5545 output;
  // unprefixed and localized URLs share one 1-hour entry per channel slug.
  const ics = url.pathname.match(/^\/(?:(?:zh-Hant|zh-Hans|ja|en)\/)?channel\/([a-z0-9-]{1,64})\/schedule\.ics$/);
  if (ics && !url.search) {
    url.pathname = `/channel/${ics[1]}/schedule.ics`;
    return { url, locale: 'public-ics', ttl: 3600, kind: 'ics' };
  }

  // Site-wide RSS 2.0 feed: public, varies only by locale. Negotiate missing
  // ts-locale identically to middleware and inject it to origin without
  // stamping Set-Cookie on the RSS response.
  if (url.pathname === '/feed.xml' && !url.search) {
    const localeCookie = cookies.get(LOCALE_COOKIE);
    if (localeCookie === undefined) {
      return {
        url,
        locale: pickBestLocale(request.headers.get('accept-language')),
        ttl: 300,
        kind: 'xml',
        injectLocale: true,
      };
    }
    const locale = localeCookie[0];
    if (localeCookie.length !== 1 || !LOCALES.has(locale)) return null;
    return { url, locale, ttl: 300, kind: 'xml' };
  }

  // These JSON handlers read only public, bounded projections. Do not
  // expand this to arbitrary /api endpoints or personalized watch HTML.
  if (/^\/api\/stream\/(youtube|twitch)\/[^/]{1,128}\/snapshot$/.test(url.pathname) && !url.search) {
    return { url, locale: 'public-json', ttl: 10, kind: 'json' };
  }
  if (/^\/api\/stream\/youtube\/[^/]{1,128}\/highlights$/.test(url.pathname) && !url.search) {
    return { url, locale: 'public-json', ttl: 15, kind: 'json' };
  }
  // The category autocomplete vocabulary: one public aggregate, no query.
  // On D1 every fill is a search-budget admission (search-budget.ts).
  if (url.pathname === '/api/categories/index' && !url.search) {
    return { url, locale: 'public-json', ttl: 3600, kind: 'json' };
  }
  // Channel and song autocomplete vocabularies: bounded public catalogs, no query.
  if ((url.pathname === '/api/channels/index' || url.pathname === '/api/songs/index') && !url.search) {
    return { url, locale: 'public-json', ttl: 300, kind: 'json' };
  }
  // Multi-view live roster and live guest candidate snapshots: bounded ≤24 rows, no query.
  if ((url.pathname === '/api/streams/live' || url.pathname === '/api/streams/live-guests') && !url.search) {
    return { url, locale: 'public-json', ttl: 30, kind: 'json' };
  }
  // Subtitle translation queue polled by /subtitles (`?v=2` fixed cache version
  // or bare path). Dynamic 60s busy / 300s idle s-maxage from origin caps TTL.
  if (url.pathname === '/api/subtitles/queue' && (url.search === '' || url.search === '?v=2')) {
    return { url, locale: 'public-json', ttl: 300, kind: 'json' };
  }
  // Newest release date for the sidebar dot: one public value, no query.
  if (url.pathname === '/api/updates/latest' && !url.search) {
    return { url, locale: 'public-json', ttl: 300, kind: 'json' };
  }
  // Live/watch collaborator snapshot: strict UUID path + optional 32-hex revision.
  if (/^\/api\/streams\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/collaborators$/i.test(url.pathname)) {
    const params = url.searchParams;
    if (!url.search) {
      url.pathname = url.pathname.toLowerCase();
      return { url, locale: 'public-json', ttl: 60, kind: 'json' };
    }
    const keys = [...params.keys()];
    const rev = params.get('revision');
    if (keys.length === 1 && keys[0] === 'revision' && rev !== null && REVISION_RE.test(rev)) {
      url.pathname = url.pathname.toLowerCase();
      url.search = `?revision=${rev}`;
      return { url, locale: 'public-json', ttl: 60, kind: 'json' };
    }
    return null;
  }
  // On-demand YouTube comments pilot: strict 11-char videoId + bounded order/cursor
  // allowlist matching lib/youtube/comments.ts (parseCommentsQuery). Invalid or
  // unsigned cursors return 400/no-store from origin and are never stored.
  const ytComments = url.pathname.match(/^\/api\/youtube\/comments\/([^/]+)$/);
  if (ytComments) {
    if (!VIDEO_ID_RE.test(ytComments[1])) return null;
    const params = url.searchParams;
    for (const key of params.keys()) {
      if (key !== 'order' && key !== 'cursor') return null;
    }
    const orders = params.getAll('order');
    const cursors = params.getAll('cursor');
    if (orders.length > 1 || cursors.length > 1) return null;
    const order = orders.length === 1 ? orders[0] : 'relevance';
    if (order !== 'relevance' && order !== 'time') return null;
    const cursor = cursors.length === 1 ? cursors[0] : null;
    if (cursor !== null && (cursor.length > 2400 || !COMMENTS_CURSOR_RE.test(cursor))) return null;
    const canonical = new URLSearchParams();
    canonical.set('order', order);
    if (cursor !== null) canonical.set('cursor', cursor);
    url.search = `?${canonical.toString()}`;
    return { url, locale: 'public-json', ttl: 300, kind: 'json' };
  }
  // Public cross-channel chat activity: bounded slug/initial/scope allowlist.
  // 302 unknown-initial redirects and 404 unknown slugs are never stored (status !== 200).
  if (url.pathname === '/api/chat/activity') {
    const params = url.searchParams;
    for (const key of params.keys()) {
      if (key !== 'slug' && key !== 'initial' && key !== 'scope') return null;
    }
    const slugs = params.getAll('slug');
    const initials = params.getAll('initial');
    const scopes = params.getAll('scope');
    if (slugs.length > 1 || initials.length > 1 || scopes.length > 1) return null;
    if (slugs.length === 1 && initials.length === 1) return null;
    const slug = slugs.length === 1 ? slugs[0] : null;
    const initial = initials.length === 1 ? initials[0] : null;
    const scope = scopes.length === 1 ? scopes[0] : 'others';
    if (slug !== null && !SLUG_RE.test(slug)) return null;
    if (initial !== null && !SLUG_RE.test(initial)) return null;
    if (scope !== 'others' && scope !== 'own') return null;
    const canonical = new URLSearchParams();
    if (slug !== null) canonical.set('slug', slug);
    else if (initial !== null) canonical.set('initial', initial);
    if (scope === 'own') canonical.set('scope', 'own');
    const qs = canonical.toString();
    url.search = qs ? `?${qs}` : '';
    return { url, locale: 'public-json', ttl: 900, kind: 'json' };
  }
  // Approved external streamers' public live snapshot (CR Cup POV discovery
  // reads it every 2 min per mounted tile). Read-only GET, no session; the
  // route already declares s-maxage=30. Interest POSTs never match here.
  if (/^\/api\/external-live\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/(youtube|twitch)$/i.test(url.pathname) && !url.search) {
    return { url, locale: 'public-json', ttl: 30, kind: 'json' };
  }
  // A watch page's subtitle track (or its short pending/none status). The
  // route asks shared caches for a week; an hour bounds how long a revised
  // track can stay stale. The runner's signed storage verification carries a
  // query, so it always reaches the origin.
  if (/^\/api\/subtitles\/(youtube|twitch)\/[^/]{1,128}$/.test(url.pathname) && !url.search) {
    return { url, locale: 'public-json', ttl: 3600, kind: 'json' };
  }

  const rule = rules.find((candidate) => {
    if (!candidate.pattern.test(url.pathname)) return false;
    if (candidate.missingCookies?.some((name) => cookies.has(name))) return false;
    if (candidate.missingQuery?.some((name) => url.searchParams.has(name))) return false;
    const required = candidate.hasQuery ?? [];
    // A client-only parameter (the server never reads it) may appear once,
    // with an audited value; it is dropped from the key below.
    const client = (candidate.clientQuery ?? []).filter(({ key }) => url.searchParams.has(key));
    if (!client.every(({ key, pattern }) =>
      url.searchParams.getAll(key).length === 1 && pattern.test(url.searchParams.get(key)))) return false;
    // Unknown/duplicate parameters would create an unbounded cache-key set
    // and might acquire semantics later. Only the exact audited twin is safe.
    return [...url.searchParams].length === required.length + client.length && required.every(({ key, value }) =>
      url.searchParams.getAll(key).length === 1 && url.searchParams.get(key) === value);
  });
  if (!rule) return null;
  // The origin still gets the visitor's URL; only the key is normalized.
  for (const { key } of rule.clientQuery ?? []) url.searchParams.delete(key);
  const html = (locale, extra) => ({
    url, locale, ttl: rule.ttl, kind: 'html', variant: htmlRepresentation(request.headers.get('user-agent')), ...extra,
  });
  if (rule.source.startsWith('/:locale(')) return html(url.pathname.split('/')[1]);
  // Auth cookies deliberately do not fragment these already-public families.
  const localeCookie = cookies.get(LOCALE_COOKIE);
  if (localeCookie === undefined) {
    // A first visit (every crawler, every new tab) would otherwise render per
    // request: middleware stamps `ts-locale`, and a Set-Cookie response is
    // never stored. Negotiate with middleware's own function, share the entry
    // a returning visitor with that cookie gets, and stamp the cookie here.
    return html(pickBestLocale(request.headers.get('accept-language')), { stampLocale: true });
  }
  const locale = localeCookie[0];
  if (localeCookie.length !== 1 || !LOCALES.has(locale)) return null;
  return html(locale);
}

/**
 * The request middleware would see on this visitor's second page load. With
 * the negotiated cookie present it rewrites onto the same locale and stamps
 * nothing, so the render is the storable returning-visitor representation.
 */
function withLocaleCookie(request, locale) {
  const headers = new Headers(request.headers);
  const jar = headers.get('cookie');
  headers.set('cookie', jar ? `${jar}; ${LOCALE_COOKIE}=${locale}` : `${LOCALE_COOKIE}=${locale}`);
  return new Request(request, { headers });
}

/** Byte-for-byte middleware's `response.cookies.set(LOCALE_COOKIE, …)`. */
function stampLocaleCookie(response, locale) {
  if (response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${LOCALE_COOKIE}=`))) return response;
  const expires = new Date(Date.now() + LOCALE_COOKIE_MAX_AGE * 1000).toUTCString();
  response.headers.append('set-cookie',
    `${LOCALE_COOKIE}=${locale}; Path=/; Expires=${expires}; Max-Age=${LOCALE_COOKIE_MAX_AGE}; SameSite=lax`);
  return response;
}

function ttlFor(response, policy) {
  if (response.status !== 200 || response.headers.has('set-cookie')) return 0;
  const vary = (response.headers.get('vary') ?? '').toLowerCase().split(',').map((v) => v.trim()).filter(Boolean);
  if (vary.some((name) => !SAFE_VARY.has(name))) return 0;
  const type = response.headers.get('content-type') ?? '';
  const expectedType = policy.kind === 'html' ? /^text\/html(?:;|$)/i
    : policy.kind === 'image' ? /^image\/png(?:;|$)/i
    : policy.kind === 'xml' ? /^application\/(?:rss\+xml|xml)(?:;|$)/i
    : policy.kind === 'ics' ? /^text\/calendar(?:;|$)/i
    : /^application\/json(?:;|$)/i;
  if (!expectedType.test(type)) return 0;
  // Next marks force-dynamic HTML private/no-store for the browser. The
  // audited, explicit CDN header is its shared-cache policy, as on Vercel.
  // Keep that browser header intact on both MISS and HIT.
  const control = response.headers.get(policy.kind === 'html' ? 'vercel-cdn-cache-control' : 'cache-control') ?? '';
  if (!/(?:^|,)\s*public(?:\s*,|\s*$)/i.test(control) || /private|no-store|no-cache/i.test(control)) return 0;
  return Math.min(policy.ttl, sMaxAge(control));
}

function marked(response, status, head = false) {
  const result = new Response(head ? null : response.body, response);
  result.headers.set(CACHE_STATUS, status);
  result.headers.delete(ORIGINAL_CONTROL);
  return result;
}

/**
 * Cache API is per-location and still invokes this inexpensive Worker path.
 * It saves OpenNext renders/DB reads, not billable Worker request counts.
 * No SWR, global in-flight promises, KV, D1 or additional background fetches.
 *
 * `origin(request, env, ctx, withhold)`: calling `withhold()` before the
 * response body ends keeps that response out of the cache whatever its status
 * and headers say. A D1 render refused part-way has already sent a cacheable
 * 200 (native-backend.ts); only the end of its body can tell.
 */
export async function cachedPublicResponse(request, env, ctx, origin, cache = globalThis.caches?.default) {
  const version = env.CF_VERSION_METADATA?.id;
  const policy = env.CF_RESPONSE_CACHE_ENABLED === '1' && version && cache ? policyFor(request) : null;
  if (!policy) return marked(await origin(request, env, ctx), 'BYPASS');
  const finish = (response, status, head) => {
    const result = marked(response, status, head);
    return policy.stampLocale ? stampLocaleCookie(result, policy.locale) : result;
  };
  const keyUrl = new URL(policy.url);
  const scope = policy.variant ? `${policy.locale}/${policy.variant}` : policy.locale;
  keyUrl.pathname = `/_vspodex/response-cache/v1/${encodeURIComponent(version)}/${scope}${keyUrl.pathname}`;
  const key = new Request(keyUrl, { method: 'GET' });
  try {
    const hit = await cache.match(key);
    if (hit) {
      const response = new Response(hit.body, hit);
      const original = response.headers.get(ORIGINAL_CONTROL);
      if (original) response.headers.set('cache-control', original);
      else response.headers.delete('cache-control');
      return finish(response, 'HIT', request.method === 'HEAD');
    }
  } catch { /* A cache outage must not cause an application outage. */ }
  let withheld = false;
  const withhold = () => { withheld = true; };
  const response = await origin((policy.injectLocale || policy.stampLocale) ? withLocaleCookie(request, policy.locale) : request, env, ctx, withhold);
  const ttl = request.method === 'GET' ? ttlFor(response, policy) : 0;
  if (ttl > 0) {
    const copy = response.clone();
    // The put starts only once the copy has been read to its end, so an
    // origin that withholds its response at any point before then is never
    // stored: the decision cannot be made from the status or the headers.
    // Cache API rejects neither the application request nor the stream when
    // a put fails. Each admitted request makes at most one put, with no retry.
    ctx.waitUntil(copy.arrayBuffer().then((body) => {
      if (withheld) return undefined;
      const stored = new Response(body, copy);
      stored.headers.set(ORIGINAL_CONTROL, copy.headers.get('cache-control') ?? '');
      stored.headers.set('cache-control', `public, max-age=${ttl}`);
      return cache.put(key, stored);
    }).catch(() => {}));
  }
  // MISS: the origin answered this request; a withheld answer is not stored.
  return finish(response, ttl > 0 ? 'MISS' : 'BYPASS');
}
