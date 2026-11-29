/**
 * Only ever render an external streamer's channel URL as a link when it is an
 * https URL on a host we expect. `external_streamer.channel_url` is written by
 * the worker's extractors AND by the grok review automation, both of which
 * are fed untrusted stream text, so a poisoned run could plant any string
 * there — and the watch page used to put it straight into `href`.
 */
const ALLOWED_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
]);

export function safeExternalHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return null;
  return url.toString();
}
