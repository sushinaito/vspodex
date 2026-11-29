export const LOCALES = ['zh-Hant', 'zh-Hans', 'en', 'ja'] as const;
export type Locale = (typeof LOCALES)[number];

// Negotiation lives in plain ESM so the Cloudflare response cache keys a
// cookie-less first visit exactly the way middleware renders it.
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  detectLocaleFromAcceptLanguage,
  pickBestLocale,
} from './locale-negotiation.mjs';
export { DEFAULT_LOCALE, LOCALE_COOKIE, LOCALE_COOKIE_MAX_AGE, detectLocaleFromAcceptLanguage, pickBestLocale };

export const LOCALE_OPTIONS: readonly { value: Locale; label: string }[] = [
  { value: 'zh-Hant', label: '繁體中文' },
  { value: 'zh-Hans', label: '简体中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
];

// The four dictionaries live in ./locales — one file per locale, so adding
// a string is a per-locale edit instead of four coordinated offsets in this
// file. zh-Hant is the source of truth (TranslationKey derives from it);
// the others are type-checked against its full key set.
import { zhHant } from './locales/zh-hant';
import { zhHans } from './locales/zh-hans';
import { en } from './locales/en';
import { ja } from './locales/ja';

export type TranslationKey = keyof typeof zhHant;
type Dictionary = Record<TranslationKey, string>;

const DICTIONARIES: Record<Locale, Dictionary> = {
  'zh-Hant': zhHant,
  'zh-Hans': zhHans,
  en,
  ja,
};

export function parseLocale(value: unknown): Locale | null {
  if (typeof value !== 'string') return null;
  return (LOCALES as readonly string[]).includes(value) ? (value as Locale) : null;
}

// `x-vercel-ip-country` is not Vercel-only: on Workers, OpenNext's middleware
// wrapper copies `request.cf.country` into it (`x-open-next-country` →
// `x-vercel-ip-country` in @opennextjs/aws `core/routingHandler.js`).
export function detectLocaleFromHeaders(headers: Pick<Headers, 'get'>): Locale | null {
  return (
    detectLocaleFromAcceptLanguage(headers.get('accept-language'))
    ?? detectLocaleFromCountry(headers.get('x-vercel-ip-country'))
  );
}

export function detectLocaleFromCountry(value: string | null): Locale | null {
  if (!value) return null;
  const country = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return null;
  if (country === 'JP') return 'ja';
  if (country === 'TW' || country === 'HK' || country === 'MO') return 'zh-Hant';
  if (country === 'CN') return 'zh-Hans';
  // SG/MY have Chinese-speaking minorities but English/Malay dominate; an
  // explicit `Accept-Language: zh-CN` from those countries still upgrades to
  // Simplified via detectLocaleFromAcceptLanguage (which runs first).
  return 'en';
}

export function localeToHtmlLang(locale: Locale): string {
  return locale;
}

export function getLocaleLabel(locale: Locale): string {
  return LOCALE_OPTIONS.find((option) => option.value === locale)?.label ?? locale;
}

/**
 * Resolve one string out of a per-locale text map (e.g. the curated
 * `stream_event.description`, written by the stream-health routine as
 * `{"ja": …, "en": …, "zh-Hant": …, "zh-Hans": …}`).
 *
 * Fallback order after the viewer's own locale: ja first (the source
 * language of nearly every event, so a partially-written map degrades to
 * the original rather than a translation of it), then the site default,
 * then the rest, then whatever single entry exists. Returns null only for
 * an empty/absent map, so callers can keep their `description && …` gates.
 */
export function pickLocalizedText(
  map: Record<string, string> | null | undefined,
  locale: Locale,
): string | null {
  if (!map) return null;
  for (const candidate of [locale, 'ja', 'zh-Hant', 'zh-Hans', 'en']) {
    const v = map[candidate];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  for (const v of Object.values(map)) {
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return null;
}

export function translate(
  locale: Locale,
  key: TranslationKey,
  values?: Record<string, string | number>,
): string {
  const template = DICTIONARIES[locale][key] ?? DICTIONARIES[DEFAULT_LOCALE][key];
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? ''));
}
