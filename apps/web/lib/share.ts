/**
 * Pure client-side share helpers (timestamp links, X/Twitter intent URLs,
 * Web Share API detection, and clipboard fallback). Zero server/API cost.
 */

export const DEFAULT_X_HASHTAGS = ['ぶいすぽ'] as const;

/**
 * Latest `?t=` the watch page seeks to (24 h, longer than any real
 * broadcast). Its `?t=` parser clamps to this, so a share link must not
 * offer a later position: the recipient would land at 24:00:00.
 */
export const MAX_WATCH_START_SECONDS = 86_400;

/**
 * A playback position as a shareable `?t=` value: whole seconds from 1 up to
 * {@link MAX_WATCH_START_SECONDS}, or null when the watch page would not
 * honour it.
 */
export function shareableStartSeconds(seconds: number | null | undefined): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return null;
  const whole = Math.floor(seconds);
  return whole > 0 && whole <= MAX_WATCH_START_SECONDS ? whole : null;
}

/**
 * Build a watch share URL from the current href, setting `?t=<floor(seconds)>`
 * when the timestamp is one the watch page honours (see
 * {@link shareableStartSeconds}) and stripping any stale `?t=` otherwise.
 */
export function buildWatchShareUrl(
  currentHref: string,
  timestampSeconds?: number | null,
): string {
  const url = new URL(currentHref);
  const start = shareableStartSeconds(timestampSeconds);
  if (start !== null) {
    url.searchParams.set('t', String(start));
  } else {
    url.searchParams.delete('t');
  }
  return url.toString();
}

/**
 * Whether a `?t=` share link would actually seek on the page being shared.
 * The watch page applies `startSeconds` only to ended roster streams (YouTube
 * via the embed's `start`, Twitch via its `time` option). Clip and
 * external-guest pages take no `startSeconds`, and live streams ignore `?t=`,
 * so offering a timestamp there would open the recipient at the start.
 */
export function watchShareHonoursTimestamp(page: {
  kind: 'stream' | 'clip' | 'external';
  status?: string | null;
}): boolean {
  return page.kind === 'stream' && page.status === 'ended';
}

/**
 * Build an X (Twitter) Web Intent share link (`https://x.com/intent/tweet`).
 * Uses `URLSearchParams` so CJK titles, channel names, and hashtags encode
 * cleanly. Leading `#` characters on hashtags are stripped because X's
 * `hashtags` parameter prepends `#` itself.
 */
export function buildXShareIntentUrl({
  url,
  title,
  channelName,
  hashtags = DEFAULT_X_HASHTAGS,
}: {
  url: string;
  title?: string;
  channelName?: string;
  hashtags?: readonly string[];
}): string {
  const params = new URLSearchParams();
  const cleanTitle = title?.trim() ?? '';
  const cleanChannel = channelName?.trim() ?? '';
  const rawText =
    cleanTitle && cleanChannel
      ? `${cleanTitle} / ${cleanChannel}`
      : cleanTitle || cleanChannel;
  if (rawText) {
    const clipped = rawText.length > 180 ? `${rawText.slice(0, 177)}…` : rawText;
    params.set('text', clipped);
  }
  params.set('url', url);
  const cleanTags = hashtags
    .map((tag) => tag.trim().replace(/^#+/, ''))
    .filter(Boolean);
  if (cleanTags.length > 0) {
    params.set('hashtags', cleanTags.join(','));
  }
  return `https://x.com/intent/tweet?${params.toString()}`;
}

export function canUseNativeShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export async function copyTextWithFallback(
  text: string,
  promptLabel: string,
): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to manual prompt fallback.
  }
  if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
    return window.prompt(promptLabel, text) !== null;
  }
  return false;
}
