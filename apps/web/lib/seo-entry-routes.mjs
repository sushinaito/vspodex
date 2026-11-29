/** Deliberately small multilingual discovery surface; no archive expansion. */
export const SEO_ENTRY_LOCALES = Object.freeze(['zh-Hant', 'ja', 'en']);
export const SEO_ENTRY_PATHS = Object.freeze(['/', '/channels', '/category', '/streams', '/streams/upcoming', '/music', '/events']);

export function isSeoEntryPath(path) {
  return SEO_ENTRY_PATHS.includes(path);
}

export function localizedEntryPath(locale, path) {
  return `/${locale}${path === '/' ? '' : path}`;
}

/** Only an exact, published entry URL may bypass locale negotiation. */
export function getLocalizedEntry(pathname) {
  const match = /^\/(zh-Hant|ja|en)(\/.*)?$/.exec(pathname);
  if (!match || !match[1]) return null;
  const path = match[2] || '/';
  return isSeoEntryPath(path) ? { locale: match[1], path } : null;
}

/**
 * Channel profiles are also published in the entry languages (owner,
 * 2026-10-11): member-name searches land there. They are discovered through
 * hreflang, not the sitemap, which stays static. Exactly one slug segment;
 * sub-pages such as `/playlists` keep a single unprefixed URL.
 */
const CHANNEL_PROFILE = /^\/channel\/[^/]+$/;

export function isSeoChannelPath(path) {
  return CHANNEL_PROFILE.test(path);
}

/** `/ja/channel/<slug>` → `{ locale: 'ja', path: '/channel/<slug>' }`. */
export function getLocalizedChannel(pathname) {
  const match = /^\/(zh-Hant|ja|en)(\/channel\/[^/]+)$/.exec(pathname);
  return match ? { locale: match[1], path: match[2] } : null;
}
