import { withSentryConfig } from '@sentry/nextjs';
import { buildTempUncacheCdnHeaders } from './lib/cdn-temp-uncache-headers.mjs';
import { SENTRY_OTEL_SERVER_EXTERNALS } from './lib/sentry-otel-externals.mjs';

/**
 * Our own Supabase host, derived from the public URL rather than wildcarded.
 *
 * `*.supabase.co` matched EVERY Supabase project on the internet, including
 * one an attacker creates for free. That let anyone hand our image optimizer
 * an arbitrary remote file to fetch, decode and cache — the decode side is
 * served by sharp/libvips, which carries the July 2026 memory-safety advisory
 * on untrusted input, and even where the managed pipeline decodes instead it
 * is unmetered transformation work billed to us.
 *
 * Nothing actually needs the wildcard: the app makes no Supabase Storage
 * calls, and no avatar/banner/thumbnail row in the database points at a
 * supabase.co host. Pinning to our own project keeps the entry useful if
 * Storage-backed images are added later without re-opening the hole.
 */
function ownSupabaseHostname() {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!raw) return null;
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

const supabaseHostname = ownSupabaseHostname();
const supabaseOrigin = supabaseHostname ? `https://${supabaseHostname}` : null;
const supabaseWssOrigin = supabaseHostname ? `wss://${supabaseHostname}` : null;

/**
 * Sentry's ingest origin, derived from the DSN rather than wildcarded.
 *
 * The CSP below is deliberately narrow (see the Supabase note above), and a
 * blanket `https://*.sentry.io` would re-open the same class of hole it closes:
 * any Sentry tenant, not ours. A DSN looks like
 * `https://<key>@o<org>.ingest.<region>.sentry.io/<project>`, so its origin is
 * exactly the one host the browser needs to reach. No DSN configured means no
 * entry is added and Sentry stays inert.
 */
function sentryIngestOrigin() {
  const raw = process.env.NEXT_PUBLIC_SENTRY_DSN;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

const sentryOrigin = sentryIngestOrigin();

/** @type {import('next').NextConfig} */
const nextConfig = {
  env: {
    NEXT_PUBLIC_USAGE_IDENTITY_MODE: process.env.DEPLOY_TARGET === 'cloudflare' ? 'browser' : 'account-and-browser',
  },
  // This repository maintains its own root AGENTS.md and CLAUDE.md.
  agentRules: false,
  reactStrictMode: true,
  experimental: {
    // Client router cache: how long the browser may replay a cached RSC
    // payload for a STATIC route without asking the server. The Next default
    // is 300s, which made the home page "sometimes stale until a manual
    // refresh": the sidebar auto-prefetches `/` on every page, and that
    // prefetch entry can itself be minutes old when the CDN serves it
    // stale-while-revalidate — so clicking Home could first-paint data from
    // before a go-live and keep showing it for up to 5 minutes (AutoRefresh
    // heals it ~30-60s later, but a glance or an F5 happens faster than that).
    // 30s is the minimum Next allows for static entries, and matches the
    // worker's live-data cadence, so a cached copy is never older than what
    // the 30s AutoRefresh tick would show anyway. Dynamic routes default to
    // 0 and stay there.
    staleTimes: {
      static: 30,
    },
  },
  // Allow channel and stream thumbnails from external CDNs.
  images: {
    // Cloudflare Workers has no built-in optimizer: /_next/image would need a
    // paid Images binding. The sources are already-sized CDN JPEGs (YouTube,
    // Twitch), so the Workers build links them directly.
    unoptimized: process.env.DEPLOY_TARGET === 'cloudflare',
    remotePatterns: [
      { protocol: 'https', hostname: 'yt3.ggpht.com' },
      { protocol: 'https', hostname: 'yt3.googleusercontent.com' },
      { protocol: 'https', hostname: 'i.ytimg.com' },
      { protocol: 'https', hostname: 'static-cdn.jtvnw.net' },
      ...(supabaseHostname ? [{ protocol: 'https', hostname: supabaseHostname }] : []),
    ],
  },
  // Workspace packages need to be transpiled because they are TS source.
  transpilePackages: ['@tsukimi/db', '@tsukimi/platform'],
  // Resolve the workspace-pinned OpenTelemetry API through Node at runtime.
  // Candidate containment for ContextAPI.with recursion; keep error reporting.
  serverExternalPackages: SENTRY_OTEL_SERVER_EXTERNALS,
  // Backwards-compat for the old `?filter=...` URLs. Dropped from `/` so the
  // homepage can be statically cached at the edge. The `/filter/*` pages
  // they used to land on were themselves folded into `/streams` (the
  // path-based legacy 308s live in middleware — see
  // `lib/public-paths.ts` `legacyStreamsRedirect`); these query-based ones
  // stay here because middleware never sees `/` with a matching `filter=`
  // once Next has applied them.
  async redirects() {
    return [
      {
        source: '/',
        has: [{ type: 'query', key: 'filter', value: 'live' }],
        destination: '/streams/live',
        permanent: false,
      },
      {
        source: '/',
        has: [{ type: 'query', key: 'filter', value: 'recent' }],
        // "Recently ended" is the Past tab's 3-day window.
        destination: '/streams?range=3d',
        permanent: false,
      },
      // Discoverable short URLs people guess (and external links / audits hit).
      { source: '/live', destination: '/', permanent: true },
      { source: '/upcoming', destination: '/streams/upcoming', permanent: true },
      // `/timetable` was removed in #949. It was in the sitemap at priority
      // 0.9, in the PWA manifest shortcuts, and the target of a cached 308
      // from `/upcoming` — so it must forward, not 404. `:path*` also covers
      // the old `/timetable/filtered` twin.
      { source: '/timetable/:path*', destination: '/streams/upcoming', permanent: true },
      // Retired orphan duplicate route; `/favorites` is the unified Following dashboard.
      { source: '/favorites/live', destination: '/favorites', permanent: true },
      // Legacy clients and link unfurlers request /favicon.ico regardless of
      // the <link rel="icon">; without this it was a 404 with a 73 KB HTML body.
      { source: '/favicon.ico', destination: '/brand/vspodex-icon-32.png', permanent: false },
    ];
  },
  // CSP and security headers.
  async headers() {
    // `connect-src` is narrowed to the only origins our client code actually
    // talks to: same-origin (Next routes) plus Supabase REST/Realtime over
    // both https and wss. `img-src` is narrowed to the CDNs that feed channel
    // avatars + stream thumbnails (mirroring next.config.images.remotePatterns
    // above), plus Supabase Storage and the OAuth provider avatar hosts that
    // sign-in writes into `profile.avatar_url` (Google, Discord, GitHub).
    // Both replace the previous `https:` wildcards so a future XSS can't exfil
    // via beacon img/connect requests to arbitrary hosts. Keep `script-src`
    // permissive — Next's inline runtime requires `unsafe-inline`/
    // `unsafe-eval` until we wire nonce middleware (separate work).
    //
    // Gotcha: when the service worker (apps/web/public/sw.js) re-issues a
    // request via `fetch(request)`, Chrome classifies that fetch as
    // `connect-src`, not as the original destination (img/script/etc.). So
    // any host the SW fetches from must live on `connect-src` here, even if
    // it's already on `img-src`. The SW currently does NOT intercept image
    // requests for exactly this reason — keep it that way unless you also
    // widen `connect-src`.
    const liveSubsDevOrigin = /^wss?:\/\/[a-z0-9.:-]+$/i.test(process.env.LIVE_SUBS_ORIGIN ?? '') ? process.env.LIVE_SUBS_ORIGIN : null;
    const csp = [
      "default-src 'self'",
      // Auto-injected Cloudflare beacons use a version suffix after beacon.min.js/.
      // Keep both exact/unversioned and version-directory sources narrowly scoped.
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.youtube.com https://s.ytimg.com https://player.twitch.tv https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/",
      "style-src 'self' 'unsafe-inline'",
      [
        // Numbered YouTube RSS hosts (i1–i4.ytimg.com) are rewritten to
        // i.ytimg.com by canonicalizeYoutubeThumbUrl / thumbAt. Do not add
        // those aliases here — the pin is the XSS exfil control.
        "img-src 'self' data: https://yt3.ggpht.com https://yt3.googleusercontent.com https://i.ytimg.com https://static-cdn.jtvnw.net",
        // X post images on /events (the news MCP endpoint admits only
        // pbs.twimg.com media) and X profile icons on campaign pages.
        'https://pbs.twimg.com',
        // /events: a linked official page's preview image. The news writer
        // stores only each site's own image host (NEWS_DB CHECKs enforce the
        // hosts): store.vspo.jp/cdn/shop/, event.vspo.jp, and media.zaiko.io
        // /zaiko/ for vspo.zaiko.io ticket pages (measured 2026-10-09).
        'https://store.vspo.jp https://event.vspo.jp https://media.zaiko.io',
        supabaseOrigin,
        'https://lh3.googleusercontent.com https://cdn.discordapp.com https://avatars.githubusercontent.com',
      ]
        .filter(Boolean)
        .join(' '),
      "font-src 'self' data:",
      // Supabase is pinned to OUR project's origin (auth + realtime), not
      // `*.supabase.co`: the wildcard matched every Supabase project on the
      // internet, including one an attacker creates for free, which is
      // precisely the exfil channel a CSP is meant to close.
      // The live-subtitle hub's viewer socket is same-origin
      // (/api/live-subs/*, lib/subtitles/live-subs.ts). Browsers older than
      // the CSP3 rule do not let 'self' cover wss:, so both site hosts are
      // spelled out; staging and production share this artifact.
      // LIVE_SUBS_ORIGIN (local development only) adds a hub running elsewhere.
      ["connect-src 'self'", supabaseOrigin, supabaseWssOrigin, sentryOrigin, 'wss://www.vspodex.app wss://staging.vspodex.app', liveSubsDevOrigin]
        .filter(Boolean)
        .join(' '),
      "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://player.twitch.tv https://www.twitch.tv",
      // No plugins, no <base> hijacking, forms post only to ourselves, and
      // nobody frames us (the CSP-level twin of X-Frame-Options: DENY).
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ');
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          { key: 'Content-Security-Policy', value: csp },
        ],
      },
      {
        // Service worker: never cache the SW file itself — clients must be able
        // to pick up new versions immediately. The SW handles its own asset
        // caching internally.
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=0, must-revalidate' },
          { key: 'Service-Worker-Allowed', value: '/' },
        ],
      },
      // CDN caching for the TEMP-UNCACHE page families, without touching ISR.
      // Rules live in lib/cdn-temp-uncache-headers.mjs (tested). Signed-in
      // public HTML shares the anonymous CDN object; filter twins stay
      // per-request via query/`ts-branch` `missing` guards. Do not move this
      // header to middleware — it never reached the CDN cacheability decision.
      ...buildTempUncacheCdnHeaders(),
    ];
  },
};

/**
 * Sentry build plugin.
 *
 * `org`/`project` are read from SENTRY_ORG / SENTRY_PROJECT in the build
 * environment rather than hardcoded, so a clone without Sentry credentials
 * builds normally.
 *
 * Source-map upload runs only when SENTRY_AUTH_TOKEN is present — that token is
 * a build-time secret, distinct from the DSN — so ordinary builds (CI, local,
 * any clone) are unaffected and a build never fails for want of a monitoring
 * credential.
 *
 * `tunnelRoute` is deliberately NOT set, deviating from Sentry's reference.
 * Tunnelling proxies every browser error report through a Vercel function to
 * evade ad-blockers, and this project's Fluid CPU allowance is already over
 * budget — we would be billing ourselves CPU for our own telemetry. The cost of
 * the deviation is that ad-blocked clients drop their reports; if error volume
 * ever looks implausibly low, this is the first thing to revisit.
 */
// Node auto-instrumentation imports Sentry's runtime WebAssembly parser in
// workerd. Keep native instrumentation-client.ts browser reporting, while
// omitting the Node build wrappers on Cloudflare.
export default process.env.DEPLOY_TARGET === 'cloudflare' ? nextConfig : withSentryConfig(nextConfig, {
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  telemetry: false,
  disableLogger: true,
  widenClientFileUpload: true,
  sourcemaps: {
    disable: !process.env.SENTRY_AUTH_TOKEN,
  },
});
