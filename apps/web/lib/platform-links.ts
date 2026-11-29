/**
 * Where a stream ACTUALLY lives — the platform → external URL + label rule.
 *
 * This ternary used to be hand-built at a dozen call sites (watch page,
 * external watch, search, songs, playlist recents, admin review, console
 * cards), so a platform-URL rule change meant finding them all. One rule,
 * one module; callers pass the platform + video id they already have.
 *
 * Client-safe by design: imports only the Platform type from
 * @tsukimi/platform (never @tsukimi/db, which pulls the postgres driver
 * into browser bundles).
 */
import type { Platform } from '@tsukimi/platform';

/** Human label — "YouTube" / "Twitch". */
export function platformLabel(platform: Platform): string {
  return platform === 'youtube' ? 'YouTube' : 'Twitch';
}

/**
 * Canonical off-site watch URL for a video/performance on its native
 * platform. Twitch VODs only exist for archived broadcasts; callers that
 * surface un-archived ended Twitch streams are already filtered by the
 * visibility seam (visibleArchiveStream).
 */
export function externalWatchUrl(platform: Platform, platformVideoId: string): string {
  return platform === 'youtube'
    ? `https://www.youtube.com/watch?v=${encodeURIComponent(platformVideoId)}`
    : `https://www.twitch.tv/videos/${encodeURIComponent(platformVideoId)}`;
}

/**
 * Off-site URL for a roster stream card/watch header. Richer than
 * {@link externalWatchUrl}: Twitch's CHANNEL url redirects to whatever the
 * channel is currently doing (often the offline splash or a new live
 * broadcast), so ended streams point at the archive directly, and live/
 * scheduled streams prefer the channel URL whenever we know the handle.
 */
export function externalStreamUrl(
  platform: Platform,
  platformVideoId: string,
  opts: { status?: string; channelHandle?: string | null } = {},
): string {
  if (platform === 'youtube') return externalWatchUrl(platform, platformVideoId);
  if (opts.status !== 'ended' && opts.channelHandle) {
    return `https://www.twitch.tv/${encodeURIComponent(opts.channelHandle)}`;
  }
  return `https://www.twitch.tv/videos/${encodeURIComponent(platformVideoId)}`;
}

/**
 * Embeddable player URL for JSON-LD / link previews (NOT the iframe src the
 * watch page mounts — that one carries autoplay/parent params and lives in
 * _player.tsx). Twitch: `?video=` plays the archive, `?channel=` the live
 * broadcast; undefined when a live Twitch stream has no known handle.
 */
export function embedStreamUrl(
  platform: Platform,
  platformVideoId: string,
  opts: { status?: string; channelHandle?: string | null } = {},
): string | undefined {
  if (platform === 'youtube') {
    return `https://www.youtube.com/embed/${encodeURIComponent(platformVideoId)}`;
  }
  if (opts.status === 'ended') {
    return `https://player.twitch.tv/?video=${encodeURIComponent(platformVideoId)}`;
  }
  return opts.channelHandle
    ? `https://player.twitch.tv/?channel=${encodeURIComponent(opts.channelHandle)}`
    : undefined;
}
