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
