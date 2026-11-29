/**
 * Client-only ad-hoc shareable multiview URL fragment codec (`#mv=`).
 *
 * Uses the URL fragment (`#mv=...`) instead of query params so arbitrary
 * viewer-assembled boards NEVER reach the server, NEVER fragment CDN caches,
 * and NEVER trigger crawler renders. Every identifier passes through
 * `parseMultiViewLink` so no arbitrary URL or Twitch reserved path can reach
 * an embed iframe.
 *
 * Grammar: `#mv=<token1>,<token2>,...`
 *   - `y:<11-char YT id>`       → YouTube stream tile
 *   - `t:<twitch login>`        → Twitch live channel tile
 *   - `tv:<twitch vod digits>`  → Twitch VOD stream tile
 *   - `cy:<11-char YT id>`      → YouTube chat tile
 *   - `ct:<twitch login>`       → Twitch live chat tile
 */
import { SECONDARY_LIMIT, type MvItemKind } from './multi-view';
import { multiViewLinkId, parseMultiViewLink, type MultiViewLink } from './multi-view-link';

export interface MvHashItem {
  kind: MvItemKind;
  link: MultiViewLink;
}

const MAX_HASH_LENGTH = 600;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const TWITCH_LOGIN = /^[a-z0-9_]{1,25}$/;
const TWITCH_VOD = /^\d{1,12}$/;

function encodeItem(item: MvHashItem): string | null {
  const { kind, link } = item;
  if (link.platform === 'youtube') {
    if (!YOUTUBE_ID.test(link.videoId)) return null;
    return `${kind === 'chat' ? 'cy' : 'y'}:${link.videoId}`;
  }
  if ('channel' in link) {
    const login = link.channel.toLowerCase();
    if (!TWITCH_LOGIN.test(login)) return null;
    const parsed = parseMultiViewLink(`https://twitch.tv/${login}`);
    if (!parsed.ok) return null;
    return `${kind === 'chat' ? 'ct' : 't'}:${login}`;
  }
  // Twitch VODs have no live chat embed.
  if (kind === 'chat' || !TWITCH_VOD.test(link.video)) return null;
  return `tv:${link.video}`;
}

export function encodeMvHash(items: readonly MvHashItem[]): string {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (tokens.length >= SECONDARY_LIMIT) break;
    const token = encodeItem(item);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens.join(',');
}

function decodeToken(token: string): MvHashItem | null {
  const colon = token.indexOf(':');
  if (colon <= 0) return null;
  const prefix = token.slice(0, colon);
  const value = token.slice(colon + 1);
  if (!value) return null;

  if (prefix === 'y' || prefix === 'cy') {
    if (!YOUTUBE_ID.test(value)) return null;
    const parsed = parseMultiViewLink(`https://youtu.be/${value}`);
    if (!parsed.ok || parsed.link.platform !== 'youtube') return null;
    return { kind: prefix === 'cy' ? 'chat' : 'stream', link: parsed.link };
  }
  if (prefix === 't' || prefix === 'ct') {
    const login = value.toLowerCase();
    if (!TWITCH_LOGIN.test(login)) return null;
    const parsed = parseMultiViewLink(`https://twitch.tv/${login}`);
    if (!parsed.ok || parsed.link.platform !== 'twitch' || !('channel' in parsed.link)) return null;
    return { kind: prefix === 'ct' ? 'chat' : 'stream', link: parsed.link };
  }
  if (prefix === 'tv') {
    if (!TWITCH_VOD.test(value)) return null;
    const parsed = parseMultiViewLink(`https://twitch.tv/videos/${value}`);
    if (!parsed.ok || parsed.link.platform !== 'twitch' || !('video' in parsed.link)) return null;
    return { kind: 'stream', link: parsed.link };
  }
  return null;
}

/**
 * Strict parse of `location.hash` for `#mv=...`. Returns `null` when absent,
 * oversized, or malformed. Items beyond `SECONDARY_LIMIT` are dropped cleanly.
 */
export function decodeMvHash(hash: string | null | undefined): MvHashItem[] | null {
  if (typeof hash !== 'string' || hash.length === 0 || hash.length > MAX_HASH_LENGTH) {
    return null;
  }
  const stripped = hash.startsWith('#') ? hash.slice(1) : hash;
  let rawMv: string | null = null;
  for (const part of stripped.split('&')) {
    if (part.startsWith('mv=')) {
      rawMv = part.slice(3);
      break;
    }
  }
  if (!rawMv) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawMv);
  } catch {
    return null;
  }
  if (!decoded || decoded.length > MAX_HASH_LENGTH) return null;

  const items: MvHashItem[] = [];
  const seen = new Set<string>();
  for (const part of decoded.split(',')) {
    const parsed = decodeToken(part.trim());
    if (!parsed) return null;
    const key = `${parsed.kind}:${multiViewLinkId(parsed.link)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (items.length < SECONDARY_LIMIT) {
      items.push(parsed);
    }
  }
  return items.length > 0 ? items : null;
}

/**
 * Build a clean shareable multiview URL (`<origin><pathname>#mv=...`),
 * stripping query parameters like `?mv=` / `?t=` so shared boards never
 * fragment server/CDN caches or carry stale event UUIDs.
 */
export function buildMultiViewShareUrl(baseHref: string, items: readonly MvHashItem[]): string | null {
  const encoded = encodeMvHash(items);
  if (!encoded) return null;
  try {
    const url = new URL(baseHref);
    url.search = '';
    url.hash = `mv=${encoded}`;
    return url.toString();
  } catch {
    return null;
  }
}

/** Convert a stream descriptor into a `MultiViewLink` suitable for `#mv=`. */
export function streamToMvLink(stream: {
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  channelHandle?: string | null;
  isArchive?: boolean;
}): MultiViewLink | null {
  if (stream.platform === 'youtube') {
    const parsed = parseMultiViewLink(`https://youtu.be/${stream.platformVideoId}`);
    return parsed.ok ? parsed.link : null;
  }
  if (stream.isArchive) {
    const parsed = parseMultiViewLink(`https://twitch.tv/videos/${stream.platformVideoId}`);
    return parsed.ok ? parsed.link : null;
  }
  const login = stream.channelHandle?.trim().toLowerCase();
  if (!login) return null;
  const parsed = parseMultiViewLink(`https://twitch.tv/${login}`);
  return parsed.ok ? parsed.link : null;
}
