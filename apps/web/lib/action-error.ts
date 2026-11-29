import type { TranslationKey } from '@/lib/i18n';
import { zhHant } from '@/lib/locales/zh-hant';

/**
 * Locale-free error strings for server actions.
 *
 * An action returns (or throws) a translation key instead of a sentence in one
 * language, and the client renders it in the viewer's locale with
 * `actionErrorText`. Interpolation values ride along as a query string:
 * `actionError.favoriteLimit?max=200`.
 *
 * Thrown messages are replaced by a generic one in production builds, so a
 * caller that catches a throw passes a `fallback` key — the specific key only
 * shows up in development. Returned (`ActionResult`) errors survive intact.
 */
export function actionError(key: TranslationKey, values?: Record<string, string | number>): string {
  if (!values) return key;
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) params.set(name, String(value));
  return `${key}?${params.toString()}`;
}

type Translate = (key: TranslationKey, values?: Record<string, string | number>) => string;

function isTranslationKey(value: string): value is TranslationKey {
  return Object.prototype.hasOwnProperty.call(zhHant, value);
}

/**
 * The viewer-facing text for an action error. A key from `actionError`
 * translates; anything else (an older action still returning a sentence) is
 * shown as it is, unless a `fallback` key is given — use one for thrown errors.
 */
export function actionErrorText(t: Translate, raw: unknown, fallback?: TranslationKey): string {
  if (typeof raw === 'string') {
    const split = raw.indexOf('?');
    const key = split < 0 ? raw : raw.slice(0, split);
    if (isTranslationKey(key)) {
      if (split < 0) return t(key);
      return t(key, Object.fromEntries(new URLSearchParams(raw.slice(split + 1))));
    }
    if (!fallback && raw) return raw;
  }
  return fallback ? t(fallback) : '';
}
