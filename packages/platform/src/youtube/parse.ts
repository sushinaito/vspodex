import { PlatformError } from '../types';

type ChannelRef = { kind: 'id' | 'handle' | 'username'; value: string };

function parseYouTubeUrl(input: string, allowShortLinks = false): URL {
  const url = new URL(input);
  const youtube = url.hostname === 'youtube.com' || url.hostname.endsWith('.youtube.com');
  if (!['http:', 'https:'].includes(url.protocol) ||
      !(youtube || (allowShortLinks && url.hostname === 'youtu.be'))) {
    throw new Error('Expected a YouTube URL');
  }
  return url;
}

export function parseChannelInput(input: string): ChannelRef {
  const t = input.trim();
  // Bare channel ID (UCxxxxxxxxxxxxxxxxxxxxxx — 24 chars, starts with UC)
  if (/^UC[\w-]{22}$/.test(t)) return { kind: 'id', value: t };
  // Bare @handle. Unicode letters are allowed and NOT optional to support:
  // YouTube issues handles like `@月見`, and an ASCII-only `\w` class silently
  // rejects every CJK-handled channel — which is exactly how a licensed
  // clipper went undiscoverable. Length floor is 2, not 3: the 3-char minimum
  // is counted in UTF-16 code units by YouTube, so a two-ideograph handle is
  // legal even though it reads as 2 characters here.
  if (/^@[\p{L}\p{N}\p{M}._-]{2,}$/u.test(t)) return { kind: 'handle', value: t.slice(1) };
  // URL forms
  try {
    const u = parseYouTubeUrl(t);
    const path = u.pathname.replace(/^\/+|\/+$/g, '');
    const parts = path.split('/');
    if (parts[0] === 'channel' && parts[1]) return { kind: 'id', value: parts[1] };
    if (parts[0]?.startsWith('@')) {
      // Percent-decode: a pasted URL for a CJK handle arrives as
      // /@%E6%9C%88%E8%A6%8B, and forHandle needs the decoded form.
      let handle = parts[0].slice(1);
      try {
        handle = decodeURIComponent(handle);
      } catch {
        // Malformed escape — fall through with the raw value.
      }
      return { kind: 'handle', value: handle };
    }
    if (parts[0] === 'c' && parts[1]) return { kind: 'username', value: parts[1] };
    if (parts[0] === 'user' && parts[1]) return { kind: 'username', value: parts[1] };
  } catch {
    // fall through
  }
  // Last resort: treat as a handle without @
  if (/^[\w.\-]{3,}$/.test(t)) return { kind: 'handle', value: t };
  throw new PlatformError(`Could not parse YouTube channel reference: ${input}`, undefined, 'not_found');
}

export function parsePlaylistInput(input: string): string {
  const t = input.trim();
  if (!t) {
    throw new PlatformError('YouTube playlist reference is empty', undefined, 'not_found');
  }
  if (/^[A-Za-z0-9_-]{13,150}$/.test(t) && !/^https?:\/\//i.test(t)) return t;
  try {
    const u = parseYouTubeUrl(t, true);
    const list = u.searchParams.get('list');
    if (list && /^[A-Za-z0-9_-]{13,150}$/.test(list)) return list;
  } catch {
    // fall through
  }
  throw new PlatformError(`Could not parse YouTube playlist reference: ${input}`, undefined, 'not_found');
}

/**
 * Parse an ISO-8601 duration as returned by YouTube's `contentDetails.duration`
 * (e.g. `PT3M37S`, `PT1H2M`, `PT45S`, `PT0S`). Returns total seconds, or null
 * when the input doesn't match the expected shape. Live/upcoming streams
 * report `PT0S` until the broadcast ends — those parse as 0.
 */
export function parseIsoDuration(s: string): number | null {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s);
  if (!m || (!m[1] && !m[2] && !m[3])) return s === 'PT0S' ? 0 : null;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const sec = m[3] ? parseInt(m[3], 10) : 0;
  return h * 3600 + min * 60 + sec;
}

/**
 * Parse `statistics.viewCount`, which YouTube returns as a decimal STRING.
 *
 * Absent means the uploader hid the counter, and that must stay null rather
 * than becoming 0 — a card showing "0 views" on a video with a hidden count is
 * a lie, whereas a missing segment is merely quiet. Anything unparseable or
 * negative is treated the same way.
 */
export function parseViewCount(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}
