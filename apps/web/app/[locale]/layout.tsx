import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AppChrome } from '@/components/app-chrome';
import { parseLocale } from '@/lib/i18n';
import {
  SITE_NAME,
  SOCIAL_IMAGE_SIZE,
  getOgLocale,
  getOgLocaleAlternates,
  getSiteDescription,
  getSiteSocialAlt,
  getSiteUrl,
  getSocialImagePath,
} from '@/lib/site-meta';

/**
 * Layout for the public, CDN-cacheable half of the site.
 *
 * The `[locale]` segment makes language part of the CDN cache key and exposes
 * the five reviewed multilingual search entry pages. Nothing here reads a
 * cookie or a header, so these routes can be prerendered and served from the edge; `middleware.ts` maps the
 * public URL (`/channels`) onto the internal one (`/en/channels`), so
 * existing unprefixed links keep working alongside explicit entry URLs.
 *
 * Do not introduce `cookies()`, `headers()` or `getSession()` into this file.
 * Any of them would make every public route dynamic again and silently return
 * the site to caching nothing — the same failure this whole segment exists to
 * fix. Per-user state belongs in a <Suspense> hole (see MusicPlayerSlot in
 * components/app-chrome.tsx) or in `app/(account)/`.
 */

export async function generateMetadata(
  { params }: { params: Promise<{ locale: string }> },
): Promise<Metadata> {
  const locale = parseLocale((await params).locale);
  // A bogus segment (`/this-does-not-exist` matches `[locale]`) makes the
  // layout below throw notFound(), and this result — not the root
  // not-found's own metadata — is what titles that page.
  if (!locale) return { title: { absolute: `404 ｜ ${SITE_NAME}` } };
  const description = getSiteDescription(locale);
  const socialAlt = getSiteSocialAlt(locale);
  const socialImage = getSocialImagePath(locale);
  const siteUrl = getSiteUrl();
  return {
    metadataBase: new URL(siteUrl),
    title: {
      default: SITE_NAME,
      template: `%s ｜ ${SITE_NAME}`,
    },
    description,
    applicationName: SITE_NAME,
    keywords: [
      'VSpo!',
      'ぶいすぽっ！',
      SITE_NAME,
      'VTuber',
      'YouTube',
      'Twitch',
      'ライブ配信',
    ],
    alternates: {
      // RSS auto-discovery — feed readers (Feedly, NetNewsWire, etc.) scan
      // for this `<link rel="alternate" type="application/rss+xml">` tag
      // when a user pastes the site URL, so this is what makes the
      // /feed.xml route discoverable without copy-pasting the path.
      types: {
        'application/rss+xml': [
          { url: '/feed.xml', title: `${SITE_NAME} stream feed` },
        ],
      },
    },
    // No `url` here: every page without its own Open Graph block inherits
    // this one, and a fixed '/' told share cards and crawlers that /channels,
    // /clips etc. were the home page. Without it, consumers use the page URL.
    openGraph: {
      title: SITE_NAME,
      description,
      siteName: SITE_NAME,
      locale: getOgLocale(locale),
      alternateLocale: getOgLocaleAlternates(locale),
      type: 'website',
      images: [
        {
          url: socialImage,
          ...SOCIAL_IMAGE_SIZE,
          alt: socialAlt,
        },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title: SITE_NAME,
      description,
      images: [socialImage],
    },
  };
}

/**
 * Only the four real locales are prerenderable. Anything else reaching this
 * segment is a hand-typed or crawled URL, not something middleware produced,
 * so it 404s rather than rendering the site under a bogus language.
 */
export function generateStaticParams() {
  return [{ locale: 'zh-Hant' }, { locale: 'zh-Hans' }, { locale: 'en' }, { locale: 'ja' }];
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  return <AppChrome locale={locale}>{children}</AppChrome>;
}
