'use client';

import { NotFoundView } from '@/components/not-found-view';
import { useI18n } from '@/components/i18n-provider';

/**
 * `notFound()` thrown by a public route (unknown channel slug, stream id…)
 * renders here, inside the `[locale]` chrome — so the segment's I18nProvider
 * already holds the SSR-accurate locale, and no cookie read is needed (the
 * previous `getRequestLocale()` returned an empty store under the
 * force-static routes and fell back to the default language). A bogus
 * locale segment never reaches this file: the layout throws first and the
 * root app/not-found.tsx takes it.
 */
export default function NotFound() {
  const { locale } = useI18n();
  return <NotFoundView locale={locale} />;
}
