import type { Locale } from '@/lib/i18n';

/**
 * Glue for the /privacy and /terms pages, which splice links, URLs and email
 * addresses into translated sentences. CJK sentences take no space around an
 * inline link and end in a full-width stop; English needs both the space and
 * a Latin period.
 */
const isCjk = (locale: Locale) => locale !== 'en';

/** Space between running text and an inline link or address. */
export function legalGap(locale: Locale): string {
  return isCjk(locale) ? '' : ' ';
}

/** Sentence end after a spliced-in URL or address. */
export function legalStop(locale: Locale): string {
  return isCjk(locale) ? '。' : '.';
}

/** "Last updated" date (a `YYYY-MM-DD` calendar day) in the page locale. */
export function formatLegalDate(day: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' })
    .format(new Date(`${day}T00:00:00Z`));
}

/** These pages are prerendered, so configure the public inbox before building. */
export function getLegalContactEmail(): string | null {
  const value = process.env.LEGAL_CONTACT_EMAIL?.trim();
  if (!value || !/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(value)) return null;
  return value;
}
