import { cookies, headers } from 'next/headers';
import { getSession, type AuthSession } from '@/lib/auth/session';
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  detectLocaleFromHeaders,
  parseLocale,
  translate,
  type Locale,
  type TranslationKey,
} from '@/lib/i18n';

/**
 * Bound translate() for server components — the one `t` every page used to
 * hand-rebind as `(key, values) => translate(locale, key, values)`.
 */
export function tFor(locale: Locale) {
  return (key: TranslationKey, values?: Record<string, string | number>) =>
    translate(locale, key, values);
}

export async function getRequestLocale(session?: AuthSession | null): Promise<Locale> {
  const cookieStore = await cookies();
  const cookieLocale = parseLocale(cookieStore.get(LOCALE_COOKIE)?.value);
  if (cookieLocale) return cookieLocale;

  // When the caller didn't pass a session and no cookie is set, fall back to
  // the signed-in user's saved DB language so a fresh browser/device sees the
  // server-rendered chrome in the same locale as <html lang> from the layout.
  // getSession() is request-cached, so this reuses any prior call.
  const resolved = session === undefined ? await getSession() : session;
  const profileLocale = parseLocale(resolved?.profile?.uiLanguage);
  if (profileLocale) return profileLocale;

  // Anonymous visitors and profiles without a stored preference get the best
  // request-level hint: browser language first, Vercel country second.
  const headerStore = await headers();
  return detectLocaleFromHeaders(headerStore) ?? DEFAULT_LOCALE;
}
