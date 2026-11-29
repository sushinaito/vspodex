import type { Metadata } from 'next';
import type { Locale } from './i18n';
import { SEO_ENTRY_LOCALES, isSeoChannelPath, isSeoEntryPath, localizedEntryPath } from './seo-entry-routes.mjs';
import { CANONICAL_SITE_URL, SITE_NAME } from './brand';
export { SITE_NAME, BRAND_MARK_PATH } from './brand';

// Localised marketing copy for `<meta description>`, OG, and Twitter cards.
// Translations preserve the original Traditional Chinese meaning: a VSpo!
// fan site aggregating YouTube/Twitch live status, schedules, chat, and
// music playlists. They name ぶいすぽっ！ and use the words people search for
// (配信予定, 直播時間表, archive): Japanese searchers type the kana name, not
// "VSpo!".
const SITE_DESCRIPTIONS: Record<Locale, string> = {
  ja: 'VspoDex は ぶいすぽっ！（VSpo!）メンバーの YouTube / Twitch 配信予定・配信状況・アーカイブ、チャット、音楽プレイリストをまとめて表示するファンサイトです。',
  'zh-Hant':
    'VspoDex 是 ぶいすぽっ！（VSpo!）專用粉絲站，聚合成員 YouTube / Twitch 開播狀態、直播時間表、存檔、聊天室與音樂播放清單。',
  'zh-Hans':
    'VspoDex 是 ぶいすぽっ！（VSpo!）专用粉丝站，聚合成员 YouTube / Twitch 开播状态、直播时间表、存档、聊天室与音乐播放列表。',
  en: 'VspoDex is a fan-built dashboard for VSpo! (ぶいすぽっ！) members — live status, stream schedules, archives, chat, and music playlists from YouTube and Twitch in one place.',
};

const SITE_SOCIAL_ALTS: Record<Locale, string> = {
  ja: 'VspoDex — VSpo! 専用ファンサイト',
  'zh-Hant': 'VspoDex - VSpo! 專用粉絲站',
  'zh-Hans': 'VspoDex - VSpo! 专用粉丝站',
  en: 'VspoDex — VSpo! fan site',
};

// OG `og:locale` requires the underscore form (`ja_JP`, not `ja-JP`).
const OG_LOCALES: Record<Locale, string> = {
  ja: 'ja_JP',
  'zh-Hant': 'zh_TW',
  'zh-Hans': 'zh_CN',
  en: 'en_US',
};

// Matches DEFAULT_LOCALE in lib/i18n.ts so the plain-string exports below
// ship the same copy a fresh visitor with no locale cookie would see in-app
// (and the same copy these constants emitted before the per-locale split).
const DEFAULT_META_LOCALE: Locale = 'zh-Hant';

// Plain-string exports kept for callers that don't have a request locale
// available (e.g. the static `opengraph-image` route segment config).
export const SITE_DESCRIPTION = SITE_DESCRIPTIONS[DEFAULT_META_LOCALE];
export const SITE_SOCIAL_ALT = SITE_SOCIAL_ALTS[DEFAULT_META_LOCALE];

const SITE_ALTERNATE_NAMES: Record<Locale, string[]> = {
  ja: ['vspodex.app', 'www.vspodex.app', SITE_SOCIAL_ALTS.ja],
  'zh-Hant': ['vspodex.app', 'www.vspodex.app', SITE_SOCIAL_ALTS['zh-Hant']],
  'zh-Hans': ['vspodex.app', 'www.vspodex.app', SITE_SOCIAL_ALTS['zh-Hans']],
  en: ['vspodex.app', 'www.vspodex.app', SITE_SOCIAL_ALTS.en],
};

export function getSiteDescription(locale: Locale): string {
  return SITE_DESCRIPTIONS[locale] ?? SITE_DESCRIPTIONS[DEFAULT_META_LOCALE];
}

export function getSiteSocialAlt(locale: Locale): string {
  return SITE_SOCIAL_ALTS[locale] ?? SITE_SOCIAL_ALTS[DEFAULT_META_LOCALE];
}

export function getOgLocale(locale: Locale): string {
  return OG_LOCALES[locale] ?? OG_LOCALES[DEFAULT_META_LOCALE];
}

export function getOgLocaleAlternates(locale: Locale): string[] {
  return Object.entries(OG_LOCALES)
    .filter(([key]) => key !== locale)
    .map(([, value]) => value);
}

/** Legacy fallback route; prefer `getSocialImagePath(locale)` for 0-CPU static assets. */
export const SOCIAL_IMAGE_PATH = '/opengraph-image';
export const SOCIAL_IMAGE_PATHS: Readonly<Record<'zh-Hant' | 'ja' | 'en', string>> = Object.freeze({
  'zh-Hant': '/brand/og-zh-Hant.png',
  ja: '/brand/og-ja.png',
  en: '/brand/og-en.png',
});
export const SOCIAL_IMAGE_SIZE = {
  width: 1200,
  height: 630,
};

/**
 * Static localized OG PNG served via Workers Static Assets (0 Worker CPU).
 * Simplified Chinese shares the Traditional Chinese card.
 */
export function getSocialImagePath(locale: Locale): string {
  if (locale === 'ja') return SOCIAL_IMAGE_PATHS.ja;
  if (locale === 'en') return SOCIAL_IMAGE_PATHS.en;
  return SOCIAL_IMAGE_PATHS['zh-Hant'];
}

/**
 * Full Open Graph block for an entry page. A page's `openGraph` replaces the
 * layout's wholesale, so this repeats the site-wide fields alongside the
 * page's own title, description and URL.
 */
export function getEntryOpenGraph(
  locale: Locale,
  { title, description, url }: { title: string; description: string; url: string },
): NonNullable<Metadata['openGraph']> {
  return {
    title,
    description,
    siteName: SITE_NAME,
    url,
    locale: getOgLocale(locale),
    alternateLocale: getOgLocaleAlternates(locale),
    type: 'website',
    images: [{ url: getSocialImagePath(locale), ...SOCIAL_IMAGE_SIZE, alt: getSiteSocialAlt(locale) }],
  };
}

function normalizeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withProtocol.replace(/\/+$/, '');
}

export function getSiteUrl() {
  // Deployment/branch URLs must never become canonical URLs or shared links.
  // An explicit override still supports local development and isolated tests.
  return (
    normalizeUrl(process.env.NEXT_PUBLIC_SITE_URL) ??
    CANONICAL_SITE_URL
  );
}

export function siteUrl(path = '/') {
  return new URL(path, getSiteUrl()).toString();
}

// Home-page Organization + WebSite markup, linked via `@id`. A browser
// extension also called "VspoDex" ranks above the site for its own name; this
// is the structured data Google reads for a site's name, alternate names and
// logo. It is a signal to search engines, not a guarantee of ranking.
export function getOrganizationJsonLd(locale: Locale): Record<string, unknown> {
  const root = siteUrl('/');
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${root}#organization`,
    name: SITE_NAME,
    alternateName: SITE_ALTERNATE_NAMES[locale] ?? SITE_ALTERNATE_NAMES[DEFAULT_META_LOCALE],
    url: root,
    logo: {
      '@type': 'ImageObject',
      url: siteUrl('/brand/vspodex-mark-512.png'),
      width: 512,
      height: 512,
    },
    description: getSiteDescription(locale),
  };
}

export function getWebSiteJsonLd(locale: Locale): Record<string, unknown> {
  const root = siteUrl('/');
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${root}#website`,
    name: SITE_NAME,
    alternateName: SITE_ALTERNATE_NAMES[locale] ?? SITE_ALTERNATE_NAMES[DEFAULT_META_LOCALE],
    url: root,
    description: getSiteDescription(locale),
    inLanguage: locale,
    publisher: { '@id': `${root}#organization` },
  };
}

// Only the reviewed entry pages and channel profiles publish language
// variants. The same metadata also canonicalizes a negotiated, unprefixed
// alias to its language.
export function getRouteAlternates(path: string, locale?: Locale): {
  canonical: string;
  languages?: Record<string, string>;
} {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (
    !locale ||
    !SEO_ENTRY_LOCALES.includes(locale) ||
    !(isSeoEntryPath(normalized) || isSeoChannelPath(normalized))
  ) {
    return { canonical: normalized };
  }
  return {
    canonical: localizedEntryPath(locale, normalized),
    languages: {
      ...Object.fromEntries(SEO_ENTRY_LOCALES.map((language) => [language, localizedEntryPath(language, normalized)])),
      'x-default': normalized,
    },
  };
}
