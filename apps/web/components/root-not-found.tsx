'use client';

import { AppChrome } from '@/components/app-chrome';
import { NotFoundView } from '@/components/not-found-view';
import { useCookieLocale } from '@/components/use-cookie-locale';

/**
 * Body of the root `app/not-found.tsx`.
 *
 * That boundary renders directly under the root layout — outside both
 * `app/[locale]/layout.tsx` and `app/(account)/layout.tsx` — so nothing has
 * mounted AppChrome for it and nothing has resolved a locale. It must not
 * read the cookie server-side either: `/_not-found` is prerendered, and
 * crawlers probing random URLs are exactly the traffic a static 404 should
 * absorb for free. So the chrome is mounted here, as a client island, with
 * the locale taken from the `ts-locale` cookie in the browser: DEFAULT_LOCALE
 * for the server markup and the hydration render, the visitor's language
 * from the first post-hydration render on — the same approach
 * components/persistent-chrome.tsx uses for the BGM player's labels.
 *
 * AppChrome is a plain component with no request-time reads, so importing it
 * from a client module just bundles it for the client; nothing dynamic leaks
 * into the root layout.
 */
export function RootNotFound() {
  const locale = useCookieLocale();
  return (
    <AppChrome locale={locale}>
      <NotFoundView locale={locale} />
    </AppChrome>
  );
}
