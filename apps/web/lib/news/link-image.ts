import type { LinkHost } from './publish';

/**
 * A linked official page's own preview image, for a post that links to it: a
 * merch post often carries only a video (whose thumbnail is a logo frame) and
 * the product shot lives on the store page; an event or ticket post's key
 * visual lives on its event.vspo.jp or vspo.zaiko.io page.
 *
 * Only the start of the page is read. Shopify puts its og:image tags in the
 * first few kilobytes, ahead of almost 400 KB of inline scripts; event.vspo.jp
 * and ZAIKO within the first 4 KB (measured from a Worker, 2026-10-09).
 */
export const LINK_HEAD_BYTES = 65_536;

/** Tiles are at most 360 CSS px wide, the featured art about 620; the store's CDN resizes and serves WebP. */
const WIDTH = 960;
const PREFERENCE = ['og:image:secure_url', 'og:image', 'twitter:image'];
const MAX_LENGTH = 400;

/**
 * Each linked site's image host, the one the page's CSP admits for it: the store's image CDN path,
 * event.vspo.jp's own files, and ZAIKO's media host for vspo.zaiko.io (measured 2026-10-09).
 */
const IMAGE_RULES: Record<LinkHost, { image: RegExp; sized: (path: string, query: string) => string }> = {
  'store.vspo.jp': {
    image: /^https:\/\/store\.vspo\.jp(\/cdn\/shop\/[A-Za-z0-9\-._~%/]+)(?:\?([A-Za-z0-9=&_.%-]*))?$/,
    // Keep the cache-busting version; replace any size with ours.
    sized: (path, query) => {
      const version = new URLSearchParams(query).get('v');
      return `https://store.vspo.jp${path}?${version && /^\d{1,20}$/.test(version) ? `v=${version}&` : ''}width=${WIDTH}`;
    },
  },
  // Static files with no resizing service: the query is dropped.
  'event.vspo.jp': { image: /^https:\/\/event\.vspo\.jp(\/[A-Za-z0-9\-._~%/]*[A-Za-z0-9\-_~%])(?:\?[^#\s]*)?$/, sized: (path) => `https://event.vspo.jp${path}` },
  'vspo.zaiko.io': { image: /^https:\/\/media\.zaiko\.io(\/zaiko\/[A-Za-z0-9\-._~/]+)(?:\?[^#\s]*)?$/, sized: (path) => `https://media.zaiko.io${path}` },
};

const decode = (value: string) =>
  value.replace(/&amp;|&#0*38;|&#x0*26;/gi, '&').replace(/&#x0*2f;|&#0*47;/gi, '/');

/** The linked site a page URL is on, or null for any other. */
function linkHost(link: string): LinkHost | null {
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && !url.port && !url.username && Object.hasOwn(IMAGE_RULES, url.hostname) ? (url.hostname as LinkHost) : null;
  } catch {
    return null;
  }
}

/** The image URL a meta tag names on the page's own image host, normalized and sized, or null for anything else. */
function siteImage(raw: string, host: LinkHost): string | null {
  const absolute = raw.startsWith('//') ? `https:${raw}` : raw.replace(/^http:\/\//i, 'https://');
  const rule = IMAGE_RULES[host];
  const match = rule.image.exec(absolute);
  const path = match?.[1];
  if (!match || !path) return null;
  // Validate the path a browser would request: dot segments, literal or percent-encoded,
  // normalize outside the image path ("/cdn/shop/%2e%2e/%2e%2e/account" is "/account").
  if (/%2e|%2f|%5c/i.test(path) || new URL(absolute).pathname !== path) return null;
  const url = rule.sized(path, match[2] ?? '');
  return url.length <= MAX_LENGTH ? url : null;
}

/** The linked site answered a lookup with this HTTP status instead of the page. */
export class LinkStatusError extends Error {
  constructor(readonly status: number) {
    super(`linked page ${status}`);
    this.name = 'LinkStatusError';
  }
}

const SITE_NAMES: Record<LinkHost, string> = { 'store.vspo.jp': 'store', 'event.vspo.jp': 'event site', 'vspo.zaiko.io': 'ticket site' };

/**
 * Why a lookup of `link` failed, for the routine's reply: the site's HTTP status, a timeout or an
 * unreachable site, named "store", "event site" or "ticket site". A fixed vocabulary, never an error's message.
 */
export function lookupFailure(error: unknown, link: string): string {
  const host = linkHost(link);
  const site = host ? SITE_NAMES[host] : 'site';
  if (error instanceof LinkStatusError && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
    return `${site} answered ${error.status}`;
  }
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') return `${site} timed out`;
  // workerd throws a plain Error with this fixed message when the connection drops.
  if (error instanceof TypeError || (error instanceof Error && /^Network connection lost\.?$/.test(error.message))) return `${site} unreachable`;
  return `${site} page unreadable`;
}

/** Failed reads in a row after which re-sends stop asking; an update still reads the page. */
export const LINK_READ_FAILURES = 4;
const RETRY_MS = 3_600_000;

/**
 * When an identical re-send may read a stored link again after `failures` failed
 * reads in a row, the last at `checkedAt`: one hour after the first, then two and
 * four. Null once the page answered (0) or after LINK_READ_FAILURES.
 */
export function nextLinkRead(checkedAt: string, failures: number): string | null {
  const last = Date.parse(checkedAt);
  if (!Number.isInteger(failures) || failures < 1 || failures >= LINK_READ_FAILURES || Number.isNaN(last)) return null;
  return new Date(last + RETRY_MS * 2 ** (failures - 1)).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * The preview image (og:image:secure_url, og:image, then twitter:image) of the page `link`, or null
 * when it names none on that site's own image host.
 */
export function linkImageFrom(head: string, link: string): string | null {
  const host = linkHost(link);
  if (!host) return null;
  const found = new Map<string, string[]>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const m of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? '';
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
    if (attrs.content && PREFERENCE.includes(key)) found.set(key, [...(found.get(key) ?? []), attrs.content]);
  }
  for (const key of PREFERENCE) {
    for (const raw of found.get(key) ?? []) {
      const image = siteImage(decode(raw.trim()), host);
      if (image) return image;
    }
  }
  return null;
}
