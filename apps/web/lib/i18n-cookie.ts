import { DEFAULT_LOCALE, LOCALE_COOKIE, parseLocale, type Locale } from './i18n';

export const LOCALE_CHANGE_EVENT = 'ts-locale-change';

/**
 * The visitor's locale as the browser sees it — the `ts-locale` cookie that
 * middleware stamps on every response.
 *
 * Client-only by construction: with no `document` (SSR) it returns
 * DEFAULT_LOCALE, which is exactly what the root layout renders, so a
 * hydration render that calls this matches the server markup. Read the real
 * value after hydration (see `useCookieLocale`).
 *
 * This is the read the root layout is NOT allowed to make server-side — a
 * `cookies()` call there un-caches the entire site. It exists for the two
 * chrome surfaces that sit above the `[locale]` segment and still need a
 * language: components/persistent-chrome.tsx and the root app/not-found.tsx.
 */
export function readCookieLocale(): Locale {
  return readLocaleFor(typeof window === 'undefined' ? null : window.location.pathname);
}

/**
 * readCookieLocale for a known pathname. Pass the router's pathname when
 * rendering (see useCookieLocale): during an App Router navigation the new
 * route renders before window.history changes, so reading window.location
 * there would still see the previous URL.
 */
export function readLocaleFor(pathname: string | null): Locale {
  if (typeof document === 'undefined') return DEFAULT_LOCALE;
  const match = new RegExp(`(?:^|;\\s*)${LOCALE_COOKIE}=([^;]+)`).exec(document.cookie);
  return parseLocale(match?.[1]) ?? urlLocale(pathname) ?? DEFAULT_LOCALE;
}

/**
 * The locale of an explicit-locale URL (`/en/updates`, `/ja/streams/live`).
 * Those pages are served without Set-Cookie so they stay shareable in the
 * response cache, so a visitor may have no cookie yet; chrome above
 * `[locale]` then follows the URL rather than the site default. A saved
 * cookie always wins (see readLocaleFor).
 */
function urlLocale(pathname: string | null): Locale | null {
  const prefix = pathname ? /^\/([^/]+)(?:\/|$)/.exec(pathname)?.[1] : undefined;
  return prefix ? parseLocale(prefix) : null;
}
