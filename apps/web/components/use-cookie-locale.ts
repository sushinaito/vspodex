'use client';

import { usePathname } from 'next/navigation';
import { useCallback, useSyncExternalStore } from 'react';
import { DEFAULT_LOCALE, type Locale } from '@/lib/i18n';
import { LOCALE_CHANGE_EVENT, readLocaleFor } from '@/lib/i18n-cookie';

const subscribe = (onChange: () => void) => {
  window.addEventListener(LOCALE_CHANGE_EVENT, onChange);
  return () => window.removeEventListener(LOCALE_CHANGE_EVENT, onChange);
};
const getServerSnapshot = (): Locale => DEFAULT_LOCALE;

/**
 * The `ts-locale` cookie, read in the browser. DEFAULT_LOCALE on the server
 * and for the hydration render (matching the root layout's markup), the real
 * value from the first post-hydration render on. For chrome mounted above
 * the `[locale]` segment only — everything below it gets the SSR-accurate
 * locale from `I18nProvider`.
 *
 * Without a cookie the value follows an explicit-locale URL, and navigation
 * can stamp the first cookie. These consumers stay mounted across client
 * navigations, so the snapshot is keyed to the router's pathname: each
 * navigation (including Back/Forward) gives React a new getSnapshot, which it
 * re-checks. The router pathname — not window.location — is the URL input,
 * because the App Router renders the new route before updating history.
 */
export function useCookieLocale(): Locale {
  const pathname = usePathname();
  const getSnapshot = useCallback(() => readLocaleFor(pathname), [pathname]);
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
