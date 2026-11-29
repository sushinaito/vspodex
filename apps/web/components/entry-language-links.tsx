'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useI18n } from './i18n-provider';
import { LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, parseLocale } from '@/lib/i18n';
import { LOCALE_CHANGE_EVENT } from '@/lib/i18n-cookie';
import { isLocalizedStreamsPath } from '@/lib/public-paths';
import { toPublicPathname } from '@/lib/public-path';
import {
  SEO_ENTRY_LOCALES,
  getLocalizedChannel,
  getLocalizedEntry,
  isSeoChannelPath,
  isSeoEntryPath,
  localizedEntryPath,
} from '@/lib/seo-entry-routes.mjs';

const LABELS: Record<string, string> = { 'zh-Hant': '繁體中文', ja: '日本語', en: 'English' };

/** Browser-only preference sync keeps the shared HTML free of Set-Cookie. */
export function EntryLanguageLinks() {
  const pathname = usePathname();
  const path = toPublicPathname(pathname);
  const { locale, t } = useI18n();

  useEffect(() => {
    // usePathname can contain the INTERNAL rewrite during SSR. Only the real
    // address bar tells us whether the visitor opened an explicit language URL.
    const visiblePath = window.location.pathname;
    const selected = getLocalizedEntry(visiblePath)?.locale
      ?? getLocalizedChannel(visiblePath)?.locale
      ?? (isLocalizedStreamsPath(visiblePath) ? parseLocale(visiblePath.split('/')[1]) : null);
    if (!selected) return;
    document.cookie = `${LOCALE_COOKIE}=${selected}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE}; SameSite=Lax`;
    document.documentElement.lang = selected;
    window.dispatchEvent(new Event(LOCALE_CHANGE_EVENT));
  }, [pathname]);

  // Entry pages and channel profiles are the published-language pages.
  if (!isSeoEntryPath(path) && !isSeoChannelPath(path)) return null;
  return (
    <nav aria-label={t('app.languageNavAria')} className="ts-entry-languages">
      {SEO_ENTRY_LOCALES.map((language) => (
        <Link
          key={language}
          href={localizedEntryPath(language, path)}
          hrefLang={language}
          lang={language}
          prefetch={false}
          aria-current={locale === language ? 'page' : undefined}
          className="ts-footer-source ts-link"
        >
          {LABELS[language]}
        </Link>
      ))}
    </nav>
  );
}
