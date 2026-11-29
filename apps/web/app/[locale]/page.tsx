import type { Metadata } from 'next';
import {
  getEntryOpenGraph,
  getOrganizationJsonLd,
  getRouteAlternates,
  getSocialImagePath,
  getWebSiteJsonLd,
  SITE_NAME,
} from '@/lib/site-meta';
import { translate } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { HomeFeed } from './_home-feed';

/**
 * The static, CDN-cached home feed — the single highest-traffic route on the
 * site, and the last big page that was still `no-store` after #765.
 *
 * Cached per locale and shared by every visitor. Freshness comes from
 * invalidation, same as /channels: the feed buckets are `cachedQuery`s tagged
 * `streams` / `poll-freshness`, and the worker POSTs those tags to
 * `app/api/internal/revalidate` on every poll tick that changed state, so a
 * go-live shows up here within ~1s + one request. The 60s ceiling is the
 * backstop for a missed webhook AND what keeps the StaleBanner honest — if
 * the worker dies it pushes nothing, so only the timer can surface the
 * "data is stale" state.
 *
 * Anything per-viewer must resolve client-side — the followed-channel glow on
 * the live cards reads `FavoritesProvider` after hydration. Under
 * `force-static` a `getSession()` would not throw; it would silently render
 * signed-out for everyone, baked into the shared page.
 *
 * Filtered views (`/?branch=…`, `/?game=…`) never reach this route:
 * middleware rewrites them onto the dynamic twin at `app/[locale]/feed/`.
 */
// TEMP-UNCACHE (2026-08-25): serve per-request while the rolling 30-day
// ISR-write quota recovers from the Aug 21–24 deploy storms (~2026-09-20).
// Revert this commit to restore force-static + revalidate.
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const locale = await localeFromParams(params);
  const alternates = getRouteAlternates('/', locale);
  // Absolute: the layout template would append the site name a second time.
  // The title names ぶいすぽっ！ and the schedule in each language, which is
  // what people search for; "VspoDex" alone matched only the brand query.
  const title = translate(locale, 'home.metaTitle');
  // Google shows this as the snippet for schedule searches (ぶいすぽ 配信予定),
  // mostly on phones, so it leads with the schedule rather than the brand.
  // It must be set at the top level too: without it `<meta name=description>`
  // falls back to the layout's site-wide description, which is left as is.
  const description = translate(locale, 'home.metaDescription');
  return {
    title: { absolute: title },
    description,
    alternates: {
      ...alternates,
      types: { 'application/rss+xml': [{ url: '/feed.xml', title: `${SITE_NAME} stream feed` }] },
    },
    openGraph: getEntryOpenGraph(locale, { title, description, url: alternates.canonical }),
    twitter: { card: 'summary_large_image', title, description, images: [getSocialImagePath(locale)] },
  };
}

export default async function HomePage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = await localeFromParams(params);
  return (
    <>
      {/* Escape `<` so the description can never close the inline script.
          Emit Organization and WebSite as separate top-level blocks linked via
          `@id`; check-head.mjs looks for the WebSite block by its type. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(getOrganizationJsonLd(locale)).replace(/</g, '\\u003c') }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(getWebSiteJsonLd(locale)).replace(/</g, '\\u003c') }}
      />
      <HomeFeed locale={locale} branch={null} game={null} />
    </>
  );
}
