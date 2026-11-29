import type { ClipWatchData } from '@/lib/clips/queries';
import { embedStreamUrl, externalStreamUrl } from '@/lib/platform-links';
import { siteUrl } from '@/lib/site-meta';
import { toIsoOrNull } from '@/lib/utils';

/**
 * schema.org VideoObject for a clip watch page, the clip counterpart of
 * `buildVideoJsonLd` in page.tsx. Without it Google sees the embedded player
 * but no video data, and Search Console lists the page as "No thumbnail URL
 * provided". Google requires name, thumbnailUrl and uploadDate; keys with no
 * value are left out rather than emitted empty, and blank strings count as no
 * value. Returns null when there is no title to name the video with.
 */
export function buildClipVideoJsonLd(clip: ClipWatchData, pageUrl: string): Record<string, unknown> | null {
  const name = clip.title.trim();
  if (!name) return null;
  const video: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name,
    description: clip.description?.trim() || name,
    // Every YouTube upload has an hqdefault image, so a clip row stored
    // without a thumbnail still gets a valid one.
    thumbnailUrl:
      clip.thumbnailUrl?.trim() || `https://i.ytimg.com/vi/${encodeURIComponent(clip.platformVideoId)}/hqdefault.jpg`,
    contentUrl: externalStreamUrl('youtube', clip.platformVideoId),
    embedUrl: embedStreamUrl('youtube', clip.platformVideoId),
    url: pageUrl,
  };
  const uploadDate = toIsoOrNull(clip.publishedAt);
  if (uploadDate) video.uploadDate = uploadDate;
  const duration = isoDuration(clip.durationSeconds);
  if (duration) video.duration = duration;
  const author = clip.clipChannel.displayName?.trim();
  if (author) {
    video.author = {
      '@type': 'Person',
      name: author,
      url: siteUrl(`/clips/channel/${encodeURIComponent(clip.clipChannel.platformChannelId)}`),
    };
  }
  return video;
}

/** Seconds as an ISO 8601 duration (PT#H#M#S); null when unknown or not positive. */
function isoDuration(seconds: number | null): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  let secs = Math.floor(seconds);
  const h = Math.floor(secs / 3600);
  secs -= h * 3600;
  const m = Math.floor(secs / 60);
  const s = secs - m * 60;
  return `PT${h > 0 ? `${h}H` : ''}${m > 0 ? `${m}M` : ''}${s > 0 || (h === 0 && m === 0) ? `${s}S` : ''}`;
}
