/**
 * YouTube Data API v3 adapter.
 *
 * Quota cost (units per call):
 *   - channels.list:           1
 *   - playlists.list:          1
 *   - videos.list:             1 per request (returns up to 50 videos in one call)
 *   - playlistItems.list:      1
 *   - search.list:           100  ← avoid; expensive. Prefer playlistItems for uploads.
 *                                  Only the clip-channel discovery sweep uses
 *                                  it, and only as a bounded bootstrap.
 *   - liveBroadcasts.list:     1
 *
 * Ordinary daily quota is shared by keys in one project. The adapter rotates
 * across `YOUTUBE_API_KEYS` (comma-separated) and surfaces 403 quotaExceeded
 * by throwing PlatformError(code='quota_exceeded') so callers can back off.
 */
import {
  type PlatformAdapter,
  type ChannelSnapshot,
  type PlatformStream,
} from '../types';
import {
  YouTubeAdapter,
  isYouTubeMembersPageToken,
  youtubeMembersPlaylistId,
  youtubeUploadsPlaylistId,
  type YouTubeChannelPlaylist,
  type YouTubeChannelProfile,
  type YouTubePlaylistSnapshot,
  type YouTubeSearchHit,
  type YouTubeUploadItem,
  type YouTubeVideoDetail,
} from './adapter';
import { type YouTubeAdapterOptions } from './client';

export { YouTubeAdapter, isYouTubeMembersPageToken, youtubeMembersPlaylistId, youtubeUploadsPlaylistId };
export type {
  YouTubePlaylistVideo,
  YouTubePlaylistSnapshot,
  YouTubeChannelPlaylist,
  YouTubeUploadItem,
  YouTubeVideoDetail,
  YouTubeSearchHit,
  YouTubeChannelProfile,
  YouTubeMembersPage,
  YouTubeMembersPageItems,
  YouTubeMembersPageAbsent,
  YouTubeVideoStatus,
  YouTubeVideoStatusPage,
} from './adapter';
export { YT_OP_COST, type QuotaOp } from './client';
export type { YouTubeAdapterOptions };
export {
  parseChannelInput,
  parsePlaylistInput,
  parseIsoDuration,
  parseViewCount,
} from './parse';
export { canonicalizeYoutubeThumbUrl } from './thumbnail-url';

// ─────────────────────────────────────────────────────────────────────────────
// Default export — singleton constructed lazily from env
// ─────────────────────────────────────────────────────────────────────────────

let _instance: YouTubeAdapter | null = null;
export const youtubeAdapter: PlatformAdapter & {
  fetchUploadStreams: YouTubeAdapter['fetchUploadStreams'];
  fetchChannelArchive: (
    platformChannelId: string,
    options?: { maxVideos?: number; signal?: AbortSignal },
  ) => Promise<ChannelSnapshot>;
  fetchPlaylist: (
    input: string,
    options?: { maxVideos?: number; signal?: AbortSignal },
  ) => Promise<YouTubePlaylistSnapshot>;
  fetchChannelPlaylists: (
    channelId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<YouTubeChannelPlaylist[]>;
  fetchVideoDurations: (
    videoIds: string[],
    options?: { signal?: AbortSignal },
  ) => Promise<Map<string, number>>;
  fetchUploads: (
    uploadsPlaylistId: string,
    options?: Parameters<YouTubeAdapter['fetchUploads']>[1],
  ) => Promise<YouTubeUploadItem[]>;
  fetchVideosByIds: (
    videoIds: string[],
    options?: Parameters<YouTubeAdapter['fetchVideosByIds']>[1],
  ) => Promise<Map<string, YouTubeVideoDetail>>;
  fetchStreamsByVideoIds: (
    videoIds: string[],
    options?: { signal?: AbortSignal; expectedChannelId?: string; requirePublicEmbedding?: boolean; onDispatch?: () => void },
  ) => Promise<PlatformStream[]>;
  fetchMembersPage: YouTubeAdapter['fetchMembersPage'];
  fetchVideoStatuses: YouTubeAdapter['fetchVideoStatuses'];
  searchVideos: (
    query: string,
    options?: {
      maxPages?: number;
      publishedAfter?: Date;
      order?: 'relevance' | 'date' | 'viewCount';
      relevanceLanguage?: string;
      signal?: AbortSignal;
      beforeRequest?: (units: number) => Promise<void>;
    },
  ) => Promise<YouTubeSearchHit[]>;
  fetchChannelProfiles: (
    channelIds: string[],
    options?: Parameters<YouTubeAdapter['fetchChannelProfiles']>[1],
  ) => Promise<Map<string, YouTubeChannelProfile>>;
} = {
  name: 'youtube',
  resolveChannel: (input, options) => getInstance().resolveChannel(input, options),
  fetchChannelSnapshot: (id, cursor, options) => getInstance().fetchChannelSnapshot(id, cursor, options),
  fetchUploadStreams: (id, cursor, options) => getInstance().fetchUploadStreams(id, cursor, options),
  fetchChannelArchive: (id, options) => getInstance().fetchChannelArchive(id, options),
  fetchPlaylist: (input, options) => getInstance().fetchPlaylist(input, options),
  fetchChannelPlaylists: (id, options) => getInstance().fetchChannelPlaylists(id, options),
  fetchVideoDurations: (ids, options) => getInstance().fetchVideoDurations(ids, options),
  fetchUploads: (playlistId, options) => getInstance().fetchUploads(playlistId, options),
  fetchVideosByIds: (ids, options) => getInstance().fetchVideosByIds(ids, options),
  fetchStreamsByVideoIds: (ids, options) => getInstance().fetchStreamsByVideoIds(ids, options),
  fetchMembersPage: (id, options) => getInstance().fetchMembersPage(id, options),
  fetchVideoStatuses: (ids, options) => getInstance().fetchVideoStatuses(ids, options),
  searchVideos: (query, options) => getInstance().searchVideos(query, options),
  fetchChannelProfiles: (ids, options) => getInstance().fetchChannelProfiles(ids, options),
};

function getInstance(): YouTubeAdapter {
  if (_instance) return _instance;
  const raw = process.env.YOUTUBE_API_KEYS ?? process.env.YOUTUBE_API_KEY;
  if (!raw) throw new Error('YOUTUBE_API_KEYS (or YOUTUBE_API_KEY) is not set');
  const apiKeys = raw.split(',').map((k) => k.trim()).filter(Boolean);
  _instance = new YouTubeAdapter({ apiKeys, onQuotaSpent: globalQuotaListener ?? undefined, beforeRequest: globalAdmission ?? undefined, requireAdmission: true });
  return _instance;
}

/**
 * Register a global listener for quota spend by the singleton youtubeAdapter.
 * Workers call this once at startup with a function that persists usage to
 * Postgres. Calling it after the adapter is constructed re-creates the
 * adapter so the new callback is picked up.
 */
let globalQuotaListener: YouTubeAdapterOptions['onQuotaSpent'] | null = null;
export function setYouTubeQuotaListener(listener: YouTubeAdapterOptions['onQuotaSpent']) {
  globalQuotaListener = listener;
  _instance = null;
}

/** Set before any hosted singleton request, including admin and one-off jobs. */
let globalAdmission: YouTubeAdapterOptions['beforeRequest'] | null = null;
export function setYouTubeQuotaAdmission(admission: YouTubeAdapterOptions['beforeRequest']) {
  globalAdmission = admission;
  _instance = null;
}
export * from './admission';
