import { DEFAULT_LOCALE, parseLocale, type Locale } from '@/lib/i18n';

/**
 * The locale for a page under `app/[locale]/`, taken from the route segment.
 *
 * Use this instead of `getRequestLocale()` in anything that renders beneath
 * `app/[locale]/`. They return the same value for a given visitor, but
 * `getRequestLocale()` reads `cookies()` and `headers()`, and a single dynamic
 * read anywhere in a route's tree makes the whole route dynamic — which means
 * `cache-control: no-store` and no CDN caching at all. Reading the segment
 * keeps the page prerenderable, once per locale.
 *
 * `middleware.ts` is what puts the locale in the segment, so in practice the
 * value is always one of the four. The fallback covers a hand-typed or crawled
 * `/xx/...` URL, which renders in the default language rather than 500ing.
 */
export async function localeFromParams(params: Promise<{ locale: string }>): Promise<Locale> {
  return parseLocale((await params).locale) ?? DEFAULT_LOCALE;
}
