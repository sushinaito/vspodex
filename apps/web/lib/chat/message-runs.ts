/**
 * Compact YouTube live-chat message runs for display.
 *
 * Ingest stringifies masterchat runs with `stringify()`, so custom channel
 * stamps land in `chat_event.message` as `:たいき:` shortcodes. The image
 * URLs stay in `raw_json->'message'`. This module turns those runs into a
 * tiny `{k,text|url}` list the watch-page SC row can render as <img>, and
 * refuses any host that is not already on the site CSP `img-src`.
 *
 * Unicode emoji stay as characters (YouTube also ships them as
 * fonts.gstatic.com PNGs, which we deliberately do not load).
 */

export type ChatMessagePart =
  | { k: 't'; text: string }
  | { k: 'e'; alt: string; url: string };

/** Hosts already allowed by `img-src` for channel stamps. */
const CUSTOM_EMOJI_HOSTS = new Set([
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
]);

/** Super Stickers currently ship from Google's lh3 avatar CDN. */
const STICKER_IMAGE_HOSTS = new Set([
  'lh3.googleusercontent.com',
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
]);

const MAX_URL_LENGTH = 2048;

export function compactMessageRuns(raw: unknown): ChatMessagePart[] | null {
  const runs = parseRunArray(raw);
  if (!runs) return null;

  const parts: ChatMessagePart[] = [];
  let sawCustom = false;

  for (const run of runs) {
    if (!isRecord(run)) continue;
    if (isRecord(run.emoji)) {
      const emoji = run.emoji;
      const alt = emojiAlt(emoji);
      if (emoji.isCustomEmoji === true) {
        const url = safeHttpsImageUrl(pickThumbnailUrl(emoji), CUSTOM_EMOJI_HOSTS);
        if (url) {
          parts.push({ k: 'e', alt, url: preferRetinaEmojiUrl(url) });
          sawCustom = true;
          continue;
        }
        if (alt) parts.push({ k: 't', text: shortcodeFallback(alt, emoji) });
        continue;
      }
      if (alt) parts.push({ k: 't', text: alt });
      continue;
    }
    if (typeof run.text === 'string' && run.text) {
      parts.push({ k: 't', text: run.text });
    }
  }

  if (!sawCustom) return null;
  return mergeAdjacentText(parts);
}

export function compactStickerUrl(raw: unknown): string | null {
  return safeHttpsImageUrl(raw, STICKER_IMAGE_HOSTS);
}

export function safeHttpsImageUrl(
  raw: unknown,
  hosts: ReadonlySet<string>,
): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port) return null;
    if (!hosts.has(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function parseRunArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function pickThumbnailUrl(emoji: Record<string, unknown>): string | null {
  const image = isRecord(emoji.image) ? emoji.image : null;
  const thumbs = Array.isArray(image?.thumbnails) ? image.thumbnails : [];
  let best: { url: string; width: number } | null = null;
  for (const thumb of thumbs) {
    if (!isRecord(thumb) || typeof thumb.url !== 'string') continue;
    const width = typeof thumb.width === 'number' ? thumb.width : 0;
    if (!best || width >= best.width) best = { url: thumb.url, width };
  }
  return best?.url ?? null;
}

function preferRetinaEmojiUrl(url: string): string {
  return url.replace(/=w24-h24-/, '=w48-h48-');
}

function emojiAlt(emoji: Record<string, unknown>): string {
  const image = isRecord(emoji.image) ? emoji.image : null;
  const accessibility = isRecord(image?.accessibility) ? image.accessibility : null;
  const data = isRecord(accessibility?.accessibilityData)
    ? accessibility.accessibilityData
    : null;
  if (typeof data?.label === 'string' && data.label) return data.label;
  // Unicode emoji id is the character itself (`😄`); custom ids are channel/id
  // paths. masterchat@1.1.0 also documents a YouTube anomaly with
  // `isCustomEmoji` absent and `emojiId === ""` — stringify emits the last
  // shortcut in that case, so an empty id must not win over shortcuts.
  if (
    typeof emoji.emojiId === 'string'
    && emoji.emojiId.length > 0
    && emoji.emojiId.length <= 8
  ) {
    return emoji.emojiId;
  }
  const shortcuts = Array.isArray(emoji.shortcuts) ? emoji.shortcuts : [];
  const named = shortcuts.find(
    (s): s is string => typeof s === 'string' && /^:[^_].*:$/.test(s),
  );
  if (named) return named;
  const first = shortcuts.find((s): s is string => typeof s === 'string' && s.length > 0);
  return first ?? '';
}

function shortcodeFallback(alt: string, emoji: Record<string, unknown>): string {
  if (alt.startsWith(':') && alt.endsWith(':')) return alt;
  const shortcuts = Array.isArray(emoji.shortcuts) ? emoji.shortcuts : [];
  const named = shortcuts.find(
    (s): s is string => typeof s === 'string' && /^:[^_].*:$/.test(s),
  );
  return named ?? `:${alt}:`;
}

function mergeAdjacentText(parts: ChatMessagePart[]): ChatMessagePart[] {
  const merged: ChatMessagePart[] = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    if (part.k === 't' && prev?.k === 't') {
      merged[merged.length - 1] = { k: 't', text: prev.text + part.text };
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
