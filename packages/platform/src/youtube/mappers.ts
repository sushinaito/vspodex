/**
 * YouTube JSON → product types.
 *
 * `mapVideo` is the product filter as well as a shape mapper: plain VOD
 * uploads (no `liveStreamingDetails`) and broadcasts with no timestamps
 * are dropped. That rule must not change — the product only surfaces
 * broadcasts.
 */
import type { PlatformStream, ResolvedChannel } from '../types';
import { canonicalizeYoutubeThumbUrl } from './thumbnail-url';

export function pickThumbnail(thumbs: YtThumbnails | undefined): string | null {
  const url = thumbs?.high?.url ?? thumbs?.medium?.url ?? thumbs?.default?.url ?? null;
  return url ? canonicalizeYoutubeThumbUrl(url) : null;
}

export function mapChannel(item: YtChannel): ResolvedChannel {
  return {
    platform: 'youtube',
    platformChannelId: item.id,
    handle: item.snippet?.customUrl ?? null,
    displayName: item.snippet?.title ?? '',
    description: item.snippet?.description ?? null,
    avatarUrl: pickThumbnail(item.snippet?.thumbnails),
    bannerUrl: item.brandingSettings?.image?.bannerExternalUrl ?? null,
    country: item.snippet?.country ?? null,
  };
}

export function mapVideo(v: YtVideo): PlatformStream | null {
  if (!v.id || !v.snippet) return null;
  const live = v.liveStreamingDetails;
  let status: PlatformStream['status'];
  let scheduledStartAt: Date | null = null;
  let actualStartAt: Date | null = null;
  let actualEndAt: Date | null = null;
  let concurrentViewers: number | null = null;

  if (live) {
    if (live.actualEndTime) {
      status = 'ended';
      actualEndAt = new Date(live.actualEndTime);
      actualStartAt = live.actualStartTime ? new Date(live.actualStartTime) : null;
      scheduledStartAt = live.scheduledStartTime ? new Date(live.scheduledStartTime) : null;
    } else if (live.actualStartTime) {
      status = 'live';
      actualStartAt = new Date(live.actualStartTime);
      scheduledStartAt = live.scheduledStartTime ? new Date(live.scheduledStartTime) : null;
      concurrentViewers = live.concurrentViewers ? parseInt(live.concurrentViewers, 10) : null;
    } else if (live.scheduledStartTime) {
      status = 'scheduled';
      scheduledStartAt = new Date(live.scheduledStartTime);
    } else {
      // Has liveStreamingDetails but no times — typically a broadcast that
      // was created and then canceled, or a premiere that turned into a VOD.
      // Skip; without any timestamp the row can't be sorted in stream feeds
      // or rendered on the watch page meaningfully.
      return null;
    }
  } else {
    // Plain VOD upload (not a livestream). Skip — the product only surfaces broadcasts.
    return null;
  }

  return {
    platformVideoId: v.id,
    title: v.snippet.title ?? '',
    description: v.snippet.description ?? null,
    status,
    scheduledStartAt,
    actualStartAt,
    actualEndAt,
    thumbnailUrl: pickThumbnail(v.snippet.thumbnails),
    concurrentViewers,
    // videos.list carries no members-only flag for an API key. Ingest inserts false and never updates the column;
    // the D1 availability lane sets is_members_only later, from the channel's UUMO playlist.
    isMembersOnly: false,
    // YouTube broadcasts that ended remain available as videos (the same id
    // resolves to a watchable VOD on youtube.com/watch). Always true.
    hasArchive: true,
    gameNameRaw: null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Minimal response shapes (subset; keeps the adapter type-safe without pulling
// in @types/gapi.client.youtube which is enormous)
// ─────────────────────────────────────────────────────────────────────────────

interface YtThumbnail {
  url?: string;
  width?: number;
  height?: number;
}
export interface YtThumbnails {
  default?: YtThumbnail;
  medium?: YtThumbnail;
  high?: YtThumbnail;
  standard?: YtThumbnail;
  maxres?: YtThumbnail;
}
export interface YtChannel {
  id: string;
  snippet?: {
    title?: string;
    description?: string;
    customUrl?: string;
    country?: string;
    thumbnails?: YtThumbnails;
  };
  contentDetails?: {
    relatedPlaylists?: { uploads?: string };
  };
  brandingSettings?: {
    image?: { bannerExternalUrl?: string };
  };
}
export interface YtChannelListResponse {
  items?: YtChannel[];
}
export interface YtPlaylist {
  id: string;
  snippet?: {
    title?: string;
    description?: string;
    thumbnails?: YtThumbnails;
  };
  contentDetails?: {
    itemCount?: number;
  };
}
export interface YtPlaylistListResponse {
  pageInfo?: { totalResults?: number };
  items?: YtPlaylist[];
  nextPageToken?: string;
}
export interface YtPlaylistItemsResponse {
  pageInfo?: { totalResults?: number };
  items?: Array<{
    snippet?: {
      title?: string;
      description?: string;
      position?: number;
      publishedAt?: string;
      thumbnails?: YtThumbnails;
      resourceId?: { videoId?: string };
    };
    contentDetails?: { videoId?: string; videoPublishedAt?: string };
  }>;
  nextPageToken?: string;
}
export interface YtSearchListResponse {
  items?: Array<{
    id?: { videoId?: string };
    snippet?: {
      title?: string;
      description?: string;
      publishedAt?: string;
      channelId?: string;
      channelTitle?: string;
    };
  }>;
  nextPageToken?: string;
}
export interface YtVideo {
  id?: string;
  status?: { privacyStatus?: string; embeddable?: boolean };
  snippet?: {
    title?: string;
    description?: string;
    publishedAt?: string;
    channelId?: string;
    channelTitle?: string;
    defaultLanguage?: string;
    defaultAudioLanguage?: string;
    thumbnails?: YtThumbnails;
  };
  liveStreamingDetails?: {
    scheduledStartTime?: string;
    actualStartTime?: string;
    actualEndTime?: string;
    concurrentViewers?: string;
    activeLiveChatId?: string;
  };
  contentDetails?: {
    duration?: string;
  };
  player?: {
    embedHtml?: string;
  };
  statistics?: {
    /** Decimal string, not a number — it can exceed 2^32. Absent when the
        uploader has hidden the count. */
    viewCount?: string;
  };
}
export interface YtVideoListResponse {
  items?: YtVideo[];
}
