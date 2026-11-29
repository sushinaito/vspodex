/**
 * First-visit locale negotiation, shared by `middleware.ts` (through
 * `lib/i18n.ts`) and the Cloudflare response cache
 * (`cloudflare/response-cache.mjs`).
 *
 * Plain ESM so the Worker wrapper can import it without the dictionaries.
 * The two callers must agree exactly: the Worker keys a cookie-less
 * visitor's cached page on this result, and middleware renders the page
 * from the same result. Change it here, never in a copy.
 */

/** @typedef {'zh-Hant' | 'zh-Hans' | 'en' | 'ja'} NegotiatedLocale */

/** @type {NegotiatedLocale} */
export const DEFAULT_LOCALE = 'zh-Hant';
export const LOCALE_COOKIE = 'ts-locale';
export const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * @param {string | null} value
 * @returns {NegotiatedLocale | null}
 */
export function detectLocaleFromAcceptLanguage(value) {
  if (!value) return null;

  const best = value
    .split(',')
    .map((entry, index) => {
      const [rawTag = '', ...params] = entry.trim().split(';');
      const qParam = params.find((param) => param.trim().toLowerCase().startsWith('q='));
      const q = qParam ? Number(qParam.split('=')[1]) : 1;
      return {
        index,
        locale: localeFromLanguageTag(rawTag),
        q: Number.isFinite(q) ? q : 0,
      };
    })
    .filter((candidate) => candidate.locale !== null && candidate.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)[0];
  return best?.locale ?? null;
}

/**
 * Pick the best supported locale for a first-time visitor based on their
 * `Accept-Language` header. Unlike `detectLocaleFromAcceptLanguage`, this
 * always returns a locale:
 *
 *   - null / empty / whitespace header → DEFAULT_LOCALE (zh-Hant), preserving
 *     the pre-middleware behavior for clients that send nothing.
 *   - any supported tag matched → that locale.
 *   - parseable header with no supported tag (e.g. `ko, vi`) → `en`. Most
 *     non-CJK locales are best served by the English UI rather than the
 *     Traditional Chinese fallback.
 *
 * @param {string | null} acceptLanguage
 * @returns {NegotiatedLocale}
 */
export function pickBestLocale(acceptLanguage) {
  if (!acceptLanguage || acceptLanguage.trim() === '') return DEFAULT_LOCALE;
  const matched = detectLocaleFromAcceptLanguage(acceptLanguage);
  if (matched) return matched;
  return 'en';
}

/**
 * @param {string} value
 * @returns {NegotiatedLocale | null}
 */
function localeFromLanguageTag(value) {
  const subtags = value
    .trim()
    .split('-')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const language = subtags[0];
  if (!language || language === '*') return null;
  if (language === 'ja') return 'ja';
  if (language === 'en') return 'en';
  if (language !== 'zh') return null;

  const variants = new Set(subtags.slice(1));
  if (variants.has('hant') || variants.has('tw') || variants.has('hk') || variants.has('mo')) {
    return 'zh-Hant';
  }
  if (variants.has('hans') || variants.has('cn') || variants.has('sg') || variants.has('my')) {
    return 'zh-Hans';
  }
  return 'zh-Hant';
}
