import type { MetadataRoute } from 'next';
import { getSiteUrl } from '@/lib/site-meta';

const LOCALES = ['zh-Hant', 'zh-Hans', 'ja', 'en'];

// /admin gates moderation tooling behind auth; /api is JSON-only and
// emits no indexable content. /favorites and /notes require auth and,
// signed-out, return only a 200 meta-refresh shell to /login (Next 15
// RSC redirect, not a 307) — keep those empty shells out of the index.
// /history and /welcome redirect the same way.
//
// `/streams?…` twins: every facet option and every numbered page on
// the browse page is a real link and an uncached serverless render
// (`lib/cdn-temp-uncache-headers.mjs` stores only the bare URLs), so a
// crawler walking `?page=1..N` × facets is a Fluid CPU burn with no
// indexable payoff — the pages also carry `noindex`. Prefix-matched:
// `/streams?` covers only the query twins; the bare `/streams`,
// `/streams/live` and `/streams/upcoming` stay open (the first and
// last are also sitemap entries via `lib/seo-entry-routes.mjs`). The
// published `/<locale>/streams` entries get the same query guard.
//
// `/search`: every results page is an uncached render costing up to eight
// queries (and D1 search rows), and the pages carry `noindex` when q is set.
//
// `/login`: every watch page links `/login?next=/watch/…`, so each one is a
// distinct uncached render. Oct 1–7 a Meta (AS32934) fetcher with plain
// Chrome UAs requested ~43K of them (2.1M Workers CPU-ms). The route has no
// locale variants; the prefix also covers every `?next=` twin.
const PUBLIC_DISALLOW = [
  '/login',
  '/search',
  ...LOCALES.map((locale) => `/${locale}/search`),
  '/live/external/',
  ...LOCALES.map((locale) => `/${locale}/live/external/`),
  '/admin',
  '/api',
  '/favorites',
  '/notes',
  '/history',
  '/welcome',
  '/streams?',
  '/streams/live?',
  '/streams/upcoming?',
  '/subtitles?',
  ...LOCALES.map((locale) => `/${locale}/subtitles?`),
  ...LOCALES.flatMap((locale) => [
    `/${locale}/streams?`,
    `/${locale}/streams/live?`,
    `/${locale}/streams/upcoming?`,
  ]),
];

// `*` spans the platform and video id; a prefix match also covers Next's
// `?<content hash>` suffix on the image URLs.
const PREVIEW_IMAGE_DISALLOW = ['/watch/', ...LOCALES.map((locale) => `/${locale}/watch/`)].flatMap(
  (prefix) => [`${prefix}*/opengraph-image`, `${prefix}*/twitter-image`],
);

export default function robots(): MetadataRoute.Robots {
  const siteUrl = getSiteUrl();
  return {
    rules: [
      {
        // Amazonbot's watch/preview-image crawl was a major Fluid CPU source.
        // Amzn-SearchBot is separate and keeps the wildcard search policy below.
        // The Vercel firewall also blocks Amazonbot before functions execute.
        userAgent: 'Amazonbot',
        disallow: '/',
      },
      {
        // This bulk crawler is separate from Meta's user fetcher and social
        // preview agents. The matching WAF rule bounds origin/database work.
        userAgent: 'meta-externalagent',
        disallow: '/',
      },
      {
        // AI-search indexers keep discovery pages but skip the watch archive:
        // on Sep 28 Claude-SearchBot made ~6.5K and meta-webindexer ~16K
        // uncached watch renders in a day, each one Worker CPU plus Supabase
        // reads. The zone WAF enforces the same split by verified-bot
        // category. A crawler obeys only its most specific group, so the
        // public exclusions are restated here rather than inherited from `*`.
        userAgent: ['Claude-SearchBot', 'OAI-SearchBot', 'PerplexityBot', 'Amzn-SearchBot', 'meta-webindexer'],
        allow: '/',
        disallow: [...PUBLIC_DISALLOW, '/watch/', ...LOCALES.map((locale) => `/${locale}/watch/`)],
      },
      {
        // Search engines keep the watch pages but skip the composited preview
        // cards. Each card render costs ~1.5–3.5 s of Worker CPU; from Nov 16,
        // 2026 Googlebot fetched 2–3.4K a day across thousands of archive
        // videos, about two thirds of all Worker CPU. The 600 s response cache
        // cannot absorb a first fetch per video, and the twitter-image alias
        // arrives hours later. The pages' VideoObject `thumbnailUrl` already
        // gives search the original thumbnail. Social fetchers (X, Discord,
        // Slack, Facebook) stay on `*` and still read the cards.
        userAgent: ['Googlebot', 'Googlebot-Image', 'bingbot'],
        allow: '/',
        disallow: [...PUBLIC_DISALLOW, ...PREVIEW_IMAGE_DISALLOW],
      },
      {
        // These Google crawlers also answer to the `Googlebot` token, so
        // without a group of their own they would inherit the card exclusion
        // above. Keep them on the public policy.
        userAgent: ['Googlebot-Video', 'Googlebot-News', 'Google-InspectionTool', 'Google-CloudVertexBot'],
        allow: '/',
        disallow: PUBLIC_DISALLOW,
      },
      {
        userAgent: '*',
        allow: '/',
        disallow: PUBLIC_DISALLOW,
      },
    ],
    sitemap: `${siteUrl}/sitemap.xml`,
    host: siteUrl,
  };
}
