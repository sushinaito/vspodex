/**
 * YouTube Data API v3 adapter. `PlatformAdapter` is two methods; this class
 * also exposes archive/playlist/search/clip ops used by the worker and web
 * app. HTTP, quota, and JSON mapping live in `client.ts` / `mappers.ts`.
 */
import {
  type PlatformAdapter,
  type ResolvedChannel,
  type ChannelSnapshot,
  type ChannelCursor,
  type FetchChannelSnapshotOptions,
  type PlatformStream,
  PlatformError,
} from '../types';
import { YouTubeClient, YT_OP_COST, type QuotaOp, type YouTubeAdapterOptions } from './client';
import {
  mapChannel,
  mapVideo,
  pickThumbnail,
  type YtChannelListResponse,
  type YtPlaylistItemsResponse,
  type YtPlaylistListResponse,
  type YtSearchListResponse,
  type YtVideoListResponse,
} from './mappers';
import { parseChannelInput, parseIsoDuration, parsePlaylistInput, parseViewCount } from './parse';

/**
 * Hard ceiling on pages walked by fetchChannelPlaylists. 50 playlists a page,
 * so this allows 1,000 playlists per channel — an order of magnitude above the
 * fattest channel on the roster (~57). It exists only as a runaway backstop:
 * the loop's real exit is YouTube dropping nextPageToken.
 */
const MAX_PLAYLIST_PAGES = 20;

/** The uploads playlist of a UC channel id (`UU` + the rest), or null for any other id shape. */
export function youtubeUploadsPlaylistId(platformChannelId: string): string | null {
  return /^UC[\w-]{22}$/.test(platformChannelId) ? `UU${platformChannelId.slice(2)}` : null;
}

/**
 * The members-only playlist of a UC channel id (`UUMO` + the id without `UC`), or null for any other id shape.
 * Same validation as `youtubeUploadsPlaylistId`.
 */
export function youtubeMembersPlaylistId(platformChannelId: string): string | null {
  return /^UC[\w-]{22}$/.test(platformChannelId) ? `UUMO${platformChannelId.slice(2)}` : null;
}

/** Items per members-only playlist page: the playlistItems.list maximum. */
const MEMBERS_PAGE_SIZE = 50;
const MEMBERS_PAGE_FIELDS = 'nextPageToken,pageInfo(totalResults),items(contentDetails(videoId,videoPublishedAt))';
const MEMBERS_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const MEMBERS_PAGE_TOKEN = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * True for a page token `fetchMembersPage` will send: 1..256 characters of [A-Za-z0-9_-]. A response's
 * nextPageToken is not held to this (YouTube may change its token alphabet), so the availability lane checks it
 * before asking for the next page and treats a token that fails as an unjudged walk, not a fetch error.
 */
export function isYouTubeMembersPageToken(token: unknown): token is string {
  return typeof token === 'string' && MEMBERS_PAGE_TOKEN.test(token);
}
/**
 * RFC 3339, the form the Data API returns. Date.parse alone is lenient (V8 reads "1" as 2001), and an
 * oldestPublishedAt that is too early widens the breaker's span, which weakens it.
 */
const MEMBERS_PUBLISHED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** One page of the channel's UUMO playlist. */
export interface YouTubeMembersPageItems {
  noMembers: false;
  /** contentDetails.videoId values in playlist order, at most 50. Each matches /^[A-Za-z0-9_-]{11}$/; a duplicate within the page throws. */
  ids: string[];
  /**
   * The earliest valid contentDetails.videoPublishedAt among items that carry one, as Date#toISOString(), or null
   * when no item carries one. The adapter is DB-agnostic: the lane converts this to the D1 stamp.
   */
  oldestPublishedAt: string | null;
  /** True when every item carries a valid videoPublishedAt. Also true for an empty page. Read by the P1 probe log. */
  allPublishedAt: boolean;
  /** Null when the field is absent. */
  nextPageToken: string | null;
  /** pageInfo.totalResults, or null when absent. */
  totalResults: number | null;
}

/** The channel has no readable members-only playlist. */
export interface YouTubeMembersPageAbsent {
  noMembers: true;
  /** 404 with reason playlistNotFound; 404 with any other reason or none ('notFound'); 403 with reason playlistItemsNotAccessible. */
  reason: 'playlistNotFound' | 'notFound' | 'playlistItemsNotAccessible';
}

export type YouTubeMembersPage = YouTubeMembersPageItems | YouTubeMembersPageAbsent;

/** Ids per videos.list call: the API's limit for the id parameter. */
const VIDEO_STATUS_BATCH = 50;
const VIDEO_STATUS_FIELDS = 'items(id,status(privacyStatus,uploadStatus))';

/** One video's status as videos.list returned it. A field the response left out is null. */
export interface YouTubeVideoStatus {
  id: string;
  privacyStatus: string | null;
  uploadStatus: string | null;
}

/**
 * The items videos.list returned, in response order. An id the API left out (for an API key, a private or deleted
 * video) has no item; the caller decides what an omission means.
 */
export interface YouTubeVideoStatusPage {
  items: YouTubeVideoStatus[];
}

function invalidStatusPage(check: string): never {
  throw new PlatformError('YouTube returned an invalid video status page', { check });
}

function parseVideoStatusPage(body: unknown, requested: ReadonlySet<string>): YouTubeVideoStatusPage {
  if (!isRecord(body)) invalidStatusPage('body');
  const rawItems = body.items;
  if (rawItems !== undefined && !Array.isArray(rawItems)) invalidStatusPage('items');
  const items: YouTubeVideoStatus[] = [];
  const seen = new Set<string>();
  for (const item of (rawItems ?? []) as unknown[]) {
    if (!isRecord(item)) invalidStatusPage('item');
    const id = item.id;
    if (typeof id !== 'string' || !requested.has(id)) invalidStatusPage('unrequested id');
    if (seen.has(id)) invalidStatusPage('duplicate id');
    seen.add(id);
    const status = item.status;
    if (status !== undefined && !isRecord(status)) invalidStatusPage('status');
    const privacyStatus = status?.privacyStatus, uploadStatus = status?.uploadStatus;
    if (privacyStatus !== undefined && typeof privacyStatus !== 'string') invalidStatusPage('privacyStatus');
    if (uploadStatus !== undefined && typeof uploadStatus !== 'string') invalidStatusPage('uploadStatus');
    items.push({ id, privacyStatus: privacyStatus ?? null, uploadStatus: uploadStatus ?? null });
  }
  return { items };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The check name rides on `cause` so a log shows which rule failed; the message stays fixed. */
function invalidMembersPage(check: string): never {
  throw new PlatformError('YouTube returned an invalid members page', { check });
}

function parseMembersPage(body: unknown): YouTubeMembersPageItems {
  if (!isRecord(body)) invalidMembersPage('body');
  const rawItems = body.items;
  if (rawItems !== undefined && !Array.isArray(rawItems)) invalidMembersPage('items');
  const items: unknown[] = rawItems ?? [];
  if (items.length > MEMBERS_PAGE_SIZE) invalidMembersPage('item count');
  const ids: string[] = [];
  const seen = new Set<string>();
  let oldestMs: number | null = null;
  let allPublishedAt = true;
  for (const item of items) {
    const details = isRecord(item) ? item.contentDetails : undefined;
    if (!isRecord(details)) invalidMembersPage('videoId');
    const videoId = details.videoId;
    if (typeof videoId !== 'string' || !MEMBERS_VIDEO_ID.test(videoId)) invalidMembersPage('videoId');
    if (seen.has(videoId)) invalidMembersPage('duplicate videoId');
    seen.add(videoId);
    ids.push(videoId);
    const publishedAt = details.videoPublishedAt;
    if (publishedAt === undefined) {
      allPublishedAt = false;
      continue;
    }
    const ms = typeof publishedAt === 'string' && MEMBERS_PUBLISHED_AT.test(publishedAt) ? Date.parse(publishedAt) : NaN;
    if (!Number.isFinite(ms)) invalidMembersPage('videoPublishedAt');
    if (oldestMs === null || ms < oldestMs) oldestMs = ms;
  }
  const nextPageToken = body.nextPageToken;
  if (nextPageToken !== undefined && (typeof nextPageToken !== 'string' || nextPageToken.length === 0)) invalidMembersPage('nextPageToken');
  const pageInfo = body.pageInfo;
  if (pageInfo !== undefined && !isRecord(pageInfo)) invalidMembersPage('pageInfo');
  const totalResults = pageInfo?.totalResults;
  if (totalResults !== undefined && (typeof totalResults !== 'number' || !Number.isSafeInteger(totalResults) || totalResults < 0)) {
    invalidMembersPage('totalResults');
  }
  return {
    noMembers: false,
    ids,
    oldestPublishedAt: oldestMs === null ? null : new Date(oldestMs).toISOString(),
    allPublishedAt,
    nextPageToken: nextPageToken ?? null,
    totalResults: totalResults ?? null,
  };
}

/** The no-members reason for a provider error, or null when the error must be rethrown. */
function membersAbsentReason(err: unknown): YouTubeMembersPageAbsent['reason'] | null {
  if (!(err instanceof PlatformError)) return null;
  const body = err.cause as { error?: { errors?: Array<{ reason?: unknown }> } } | null | undefined;
  const reason = body?.error?.errors?.[0]?.reason;
  if (err.code === 'not_found') return reason === 'playlistNotFound' ? 'playlistNotFound' : 'notFound';
  if (err.code === 'unauthorized' && reason === 'playlistItemsNotAccessible') return 'playlistItemsNotAccessible';
  return null;
}

export interface YouTubePlaylistVideo {
  videoId: string;
  title: string | null;
  thumbnailUrl: string | null;
  position: number;
}

export interface YouTubePlaylistSnapshot {
  playlistId: string;
  title: string | null;
  videos: YouTubePlaylistVideo[];
}

export interface YouTubeChannelPlaylist {
  playlistId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  itemCount: number;
}

/** One entry from an uploads-playlist walk. VODs included — see `fetchUploads`. */
export interface YouTubeUploadItem {
  videoId: string;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  publishedAt: string | null;
}

/** Full per-video detail from `videos.list`. See `fetchVideosByIds`. */
export interface YouTubeVideoDetail {
  videoId: string;
  channelId: string | null;
  channelTitle: string | null;
  title: string;
  description: string | null;
  thumbnailUrl: string | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  /** BCP-47 language of the title and description, when the uploader set it. */
  defaultLanguage: string | null;
  /** BCP-47 language spoken in the default audio track, when set. */
  defaultAudioLanguage: string | null;
  isLivestream: boolean;
  /**
   * width/height of the player embed, i.e. the video's true aspect ratio.
   * <1 means portrait. This is the only free, reliable Shorts signal the API
   * offers — duration alone is wrong in both directions (YouTube's Shorts
   * ceiling is 3 minutes, and plenty of landscape clips are under a minute).
   * Null when the player part was unavailable.
   */
  aspectRatio: number | null;
  /**
   * Lifetime views. Null when the uploader has hidden the counter — which is
   * NOT the same as zero, so callers must keep the distinction rather than
   * coalescing it away.
   */
  viewCount: number | null;
}

/** Channel-level profile fields. See `fetchChannelProfiles`. */
export interface YouTubeChannelProfile {
  channelId: string;
  title: string | null;
  description: string | null;
  avatarUrl: string | null;
  uploadsPlaylistId: string | null;
}

/** One `search.list` hit. Descriptions here are truncated — see `searchVideos`. */
export interface YouTubeSearchHit {
  videoId: string;
  channelId: string;
  channelTitle: string | null;
  title: string;
  descriptionSnippet: string | null;
  publishedAt: string | null;
}

export class YouTubeAdapter implements PlatformAdapter {
  readonly name = 'youtube' as const;
  private readonly client: YouTubeClient;

  constructor(opts: YouTubeAdapterOptions) {
    this.client = new YouTubeClient(opts);
  }

  // ───────────────────────────────────────────────────────────────────────
  // resolveChannel — accepts a URL, @handle, or raw channel ID
  // ───────────────────────────────────────────────────────────────────────

  async resolveChannel(input: string, options?: Pick<FetchChannelSnapshotOptions, 'onDispatch'>): Promise<ResolvedChannel> {
    const trimmed = input.trim();
    const ref = parseChannelInput(trimmed);

    let url: URL;
    if (ref.kind === 'id') {
      url = this.buildUrl('/channels', { id: ref.value, part: 'snippet,brandingSettings' });
    } else if (ref.kind === 'handle') {
      url = this.buildUrl('/channels', { forHandle: ref.value, part: 'snippet,brandingSettings' });
    } else {
      // ref.kind === 'username' — legacy /user/<name>; deprecated but still resolvable
      url = this.buildUrl('/channels', { forUsername: ref.value, part: 'snippet,brandingSettings' });
    }

    const data = await this.callJson<YtChannelListResponse>(url, 'channels.list', undefined, undefined, options?.onDispatch);
    const item = data.items?.[0];
    if (!item) {
      throw new PlatformError(`YouTube channel not found for input: ${trimmed}`, undefined, 'not_found');
    }
    return mapChannel(item);
  }

  // ───────────────────────────────────────────────────────────────────────
  // fetchChannelSnapshot — uploads playlist + live broadcasts
  // ───────────────────────────────────────────────────────────────────────

  async fetchChannelSnapshot(
    platformChannelId: string,
    _cursor: ChannelCursor,
    options?: FetchChannelSnapshotOptions,
  ): Promise<ChannelSnapshot> {
    const signal = options?.signal;
    // Step 1: read channel + uploads playlist ID. (1 unit)
    const chUrl = this.buildUrl('/channels', {
      id: platformChannelId,
      part: 'snippet,contentDetails,brandingSettings',
    });
    const chData = await this.callJson<YtChannelListResponse>(chUrl, 'channels.list', signal, undefined, options?.onDispatch);
    const ch = chData.items?.[0];
    if (!ch) {
      throw new PlatformError(`YouTube channel ${platformChannelId} not found`, undefined, 'not_found');
    }
    const uploadsPlaylistId = ch.contentDetails?.relatedPlaylists?.uploads;
    const streams = await this.recentUploadStreams(platformChannelId, uploadsPlaylistId, options);

    return {
      channel: {
        displayName: ch.snippet?.title ?? '',
        avatarUrl: pickThumbnail(ch.snippet?.thumbnails),
        bannerUrl: ch.brandingSettings?.image?.bannerExternalUrl ?? null,
        description: ch.snippet?.description ?? null,
      },
      streams,
    };
  }

  /**
   * The streams of `fetchChannelSnapshot` without channels.list (2 units
   * instead of 3), for callers that refresh channel metadata on their own
   * cadence. A UC channel id derives its uploads playlist (`UU` + the rest),
   * as the clip ingest does; any other id falls back to the full snapshot.
   */
  async fetchUploadStreams(
    platformChannelId: string,
    cursor: ChannelCursor,
    options?: FetchChannelSnapshotOptions,
  ): Promise<{ streams: PlatformStream[] }> {
    const uploadsPlaylistId = youtubeUploadsPlaylistId(platformChannelId);
    if (!uploadsPlaylistId) {
      const { streams } = await this.fetchChannelSnapshot(platformChannelId, cursor, options);
      return { streams };
    }
    return { streams: await this.recentUploadStreams(platformChannelId, uploadsPlaylistId, options) };
  }

  private async recentUploadStreams(
    platformChannelId: string,
    uploadsPlaylistId: string | undefined,
    options?: FetchChannelSnapshotOptions,
  ): Promise<PlatformStream[]> {
    const signal = options?.signal;
    // Step 2: take the most recent ~10 video IDs from the uploads playlist. (1 unit)
    const videoIds: string[] = [];
    if (uploadsPlaylistId) {
      const plUrl = this.buildUrl('/playlistItems', {
        playlistId: uploadsPlaylistId,
        part: 'contentDetails',
        maxResults: '10',
      });
      const plData = await this.callJson<YtPlaylistItemsResponse>(plUrl, 'playlistItems.list', signal, undefined, options?.onDispatch);
      for (const item of plData.items ?? []) {
        const id = item.contentDetails?.videoId;
        if (id) videoIds.push(id);
      }
    }

    // Step 3: enrich those video IDs with live + scheduling info. (1 unit per call, batched 50)
    const streams: PlatformStream[] = [];
    if (videoIds.length > 0) {
      const vUrl = this.buildUrl('/videos', {
        id: videoIds.join(','),
        part: 'snippet,liveStreamingDetails,status',
      });
      const vData = await this.callJson<YtVideoListResponse>(vUrl, 'videos.list', signal, undefined, options?.onDispatch);
      for (const v of vData.items ?? []) {
        if (options?.requirePublicEmbedding && (v.snippet?.channelId!==platformChannelId || v.status?.privacyStatus!=='public' || v.status?.embeddable!==true)) continue;
        const stream = mapVideo(v);
        if (stream) streams.push(stream);
      }
    }
    return streams;
  }

  // ───────────────────────────────────────────────────────────────────────
  // fetchChannelArchive — paginate the uploads playlist, return all live broadcasts
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Walk the channel's uploads playlist back as far as `maxVideos`, batch-enrich
   * with videos.list, and return every entry that has liveStreamingDetails (i.e.
   * was a livestream — finished, currently live, or scheduled). Plain VOD
   * uploads are filtered out by mapVideo.
   *
   * Cost (units): 1 (channels.list) + ceil(N/50) (playlistItems.list) +
   * ceil(N/50) (videos.list) ≈ 1 + 2·ceil(N/50). For N=2000 → 81 units; for
   * a 30-channel roster at N=2000 each → ~2.4k units, well inside the 60k
   * daily ceiling.
   *
   * Pagination stops when EITHER the playlist is exhausted OR maxVideos is
   * reached. Items are processed in playlist order (newest first), so a low
   * cap still yields the most recent N entries. The default cap (10000) is
   * a safety guard rather than a real ceiling — most VTuber channels have
   * well under 5000 lifetime uploads. The loop exits naturally as soon as
   * `nextPageToken` is missing.
   */
  async fetchChannelArchive(
    platformChannelId: string,
    options: { maxVideos?: number; signal?: AbortSignal } = {},
  ): Promise<ChannelSnapshot> {
    const signal = options.signal;
    const maxVideos = options.maxVideos ?? 10000;

    // Step 1: read channel + uploads playlist ID. (1 unit)
    const chUrl = this.buildUrl('/channels', {
      id: platformChannelId,
      part: 'snippet,contentDetails,brandingSettings',
    });
    const chData = await this.callJson<YtChannelListResponse>(chUrl, 'channels.list', signal);
    const ch = chData.items?.[0];
    if (!ch) {
      throw new PlatformError(`YouTube channel ${platformChannelId} not found`, undefined, 'not_found');
    }
    const uploadsPlaylistId = ch.contentDetails?.relatedPlaylists?.uploads;

    const videoIds: string[] = [];
    if (uploadsPlaylistId) {
      // Step 2: paginate the uploads playlist, collecting video IDs until the
      // cap or end of playlist. (1 unit per page, 50 items per page.)
      let pageToken: string | undefined;
      while (videoIds.length < maxVideos) {
        const params: Record<string, string> = {
          playlistId: uploadsPlaylistId,
          part: 'contentDetails',
          maxResults: '50',
        };
        if (pageToken) params.pageToken = pageToken;
        const plUrl = this.buildUrl('/playlistItems', params);
        const plData = await this.callJson<YtPlaylistItemsResponse>(
          plUrl,
          'playlistItems.list',
          signal,
        );
        for (const item of plData.items ?? []) {
          const id = item.contentDetails?.videoId;
          if (id) videoIds.push(id);
          if (videoIds.length >= maxVideos) break;
        }
        if (!plData.nextPageToken) break;
        pageToken = plData.nextPageToken;
      }
    }

    // Step 3: enrich in batches of 50. videos.list accepts a comma-separated
    // `id` and returns up to 50 in one call. (1 unit per call.)
    const streams: PlatformStream[] = [];
    for (let i = 0; i < videoIds.length; i += 50) {
      const batch = videoIds.slice(i, i + 50);
      const vUrl = this.buildUrl('/videos', {
        id: batch.join(','),
        part: 'snippet,liveStreamingDetails,status',
      });
      const vData = await this.callJson<YtVideoListResponse>(vUrl, 'videos.list', signal);
      for (const v of vData.items ?? []) {
        const stream = mapVideo(v);
        if (stream) streams.push(stream);
      }
    }

    return {
      channel: {
        displayName: ch.snippet?.title ?? '',
        avatarUrl: pickThumbnail(ch.snippet?.thumbnails),
        bannerUrl: ch.brandingSettings?.image?.bannerExternalUrl ?? null,
        description: ch.snippet?.description ?? null,
      },
      streams,
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // fetchVideoDurations — batched contentDetails.duration lookup
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Fetch ISO-8601 durations for the given video IDs and return them as a
   * map keyed by video ID. Used by the duration backfill script to correct
   * mismatched `performance.duration_seconds` values.
   *
   * Cost (units): ceil(N/50) videos.list calls. 50k videos → 1k units.
   *
   * Notes:
   *   - IDs missing from the response (deleted, private, region-blocked) are
   *     omitted from the returned map.
   *   - Live and upcoming streams report `PT0S` until the broadcast ends; we
   *     map those to 0 and let the caller decide whether to skip.
   */
  async fetchVideoDurations(
    videoIds: string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const signal = options.signal;
    for (let i = 0; i < videoIds.length; i += 50) {
      const batch = videoIds.slice(i, i + 50);
      const url = this.buildUrl('/videos', {
        id: batch.join(','),
        part: 'contentDetails',
      });
      const data = await this.callJson<YtVideoListResponse>(url, 'videos.list', signal);
      for (const v of data.items ?? []) {
        const id = v.id;
        const iso = v.contentDetails?.duration;
        if (!id || !iso) continue;
        const sec = parseIsoDuration(iso);
        if (sec !== null) out.set(id, sec);
      }
    }
    return out;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Clip ingest surface — see docs/spec-clips-tab-2026-07-25.md
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Walk a channel's uploads playlist and return raw upload entries — video
   * id, title, description and publish time — **without** filtering out plain
   * VODs. `fetchChannelArchive` deliberately drops anything lacking
   * `liveStreamingDetails` (see `mapVideo`), which is exactly wrong for clips:
   * a clip is always a VOD.
   *
   * `part=snippet` on playlistItems already carries the description, which is
   * the only field the licence parser needs, so a cheap poll can skip
   * `videos.list` entirely and only enrich ids it hasn't seen before.
   *
   * Cost (units): ceil(N/50) playlistItems.list. 50 newest uploads → 1 unit.
   */
  async fetchUploads(
    uploadsPlaylistId: string,
    options: {
      maxVideos?: number;
      signal?: AbortSignal;
      beforeRequest?: (units: number) => Promise<void>;
    } = {},
  ): Promise<YouTubeUploadItem[]> {
    const maxVideos = Math.max(1, options.maxVideos ?? 50);
    const signal = options.signal;
    const out: YouTubeUploadItem[] = [];
    let pageToken: string | undefined;

    while (out.length < maxVideos) {
      const params: Record<string, string> = {
        playlistId: uploadsPlaylistId,
        part: 'snippet,contentDetails',
        maxResults: String(Math.min(50, maxVideos - out.length)),
      };
      if (pageToken) params.pageToken = pageToken;
      const url = this.buildUrl('/playlistItems', params);
      const page = await this.callJson<YtPlaylistItemsResponse>(
        url,
        'playlistItems.list',
        signal,
        options.beforeRequest,
      );
      for (const item of page.items ?? []) {
        const videoId = item.contentDetails?.videoId ?? item.snippet?.resourceId?.videoId;
        if (!videoId) continue;
        out.push({
          videoId,
          title: item.snippet?.title ?? '',
          description: item.snippet?.description ?? null,
          thumbnailUrl: pickThumbnail(item.snippet?.thumbnails),
          // contentDetails.videoPublishedAt is the *video's* publish time;
          // snippet.publishedAt is when it was added to the playlist. For an
          // uploads playlist they usually agree, but not for re-adds.
          publishedAt:
            item.contentDetails?.videoPublishedAt ?? item.snippet?.publishedAt ?? null,
        });
        if (out.length >= maxVideos) break;
      }
      if (!page.nextPageToken) break;
      pageToken = page.nextPageToken;
    }

    return out;
  }

  /**
   * Batch-fetch full video detail for arbitrary ids — snippet (incl. the
   * untruncated description and separate metadata/audio language tags),
   * contentDetails
   * (duration), `statistics` (view count) and `liveStreamingDetails` when
   * present.
   *
   * The language tags and view count cost nothing extra because they ride a
   * call we already make. The language tags must stay separate:
   * `defaultLanguage` describes title and description, while
   * `defaultAudioLanguage` describes spoken audio.
   *
   * Cost (units): ceil(N/50) videos.list. Ids that are missing from the
   * response (deleted, private, region-blocked) are simply absent from the
   * map — callers must treat a miss as "gone", not as an error.
   */
  async fetchVideosByIds(
    videoIds: string[],
    options: {
      signal?: AbortSignal;
      beforeRequest?: (units: number) => Promise<void>;
    } = {},
  ): Promise<Map<string, YouTubeVideoDetail>> {
    const out = new Map<string, YouTubeVideoDetail>();
    const signal = options.signal;
    for (let i = 0; i < videoIds.length; i += 50) {
      const batch = videoIds.slice(i, i + 50);
      if (batch.length === 0) continue;
      const url = this.buildUrl('/videos', {
        id: batch.join(','),
        // `player` and `statistics` cost nothing — videos.list is 1 unit
        // regardless of parts. player's embedHtml carries the real aspect
        // ratio; maxHeight pins the embed to a known height so width/height is
        // the true ratio rather than YouTube's default 480x270 box.
        part: 'snippet,contentDetails,liveStreamingDetails,player,statistics',
        maxHeight: '8192',
      });
      const data = await this.callJson<YtVideoListResponse>(
        url,
        'videos.list',
        signal,
        options.beforeRequest,
      );
      for (const v of data.items ?? []) {
        if (!v.id) continue;
        const iso = v.contentDetails?.duration;
        const dims = /width="(\d+)"\s+height="(\d+)"/.exec(v.player?.embedHtml ?? '');
        const embedW = dims ? Number(dims[1]) : null;
        const embedH = dims ? Number(dims[2]) : null;
        out.set(v.id, {
          videoId: v.id,
          channelId: v.snippet?.channelId ?? null,
          channelTitle: v.snippet?.channelTitle ?? null,
          title: v.snippet?.title ?? '',
          description: v.snippet?.description ?? null,
          thumbnailUrl: pickThumbnail(v.snippet?.thumbnails),
          publishedAt: v.snippet?.publishedAt ?? null,
          durationSeconds: iso ? parseIsoDuration(iso) : null,
          defaultLanguage: v.snippet?.defaultLanguage ?? null,
          defaultAudioLanguage: v.snippet?.defaultAudioLanguage ?? null,
          isLivestream: Boolean(v.liveStreamingDetails),
          aspectRatio: embedW && embedH ? embedW / embedH : null,
          viewCount: parseViewCount(v.statistics?.viewCount),
        });
      }
    }
    return out;
  }

  /**
   * Batch-resolve arbitrary video ids straight to `PlatformStream`s, bypassing
   * the uploads playlist entirely.
   *
   * `fetchChannelSnapshot` discovers streams through the channel's `UU…`
   * uploads playlist, and YouTube omits members-only videos from that playlist
   * for unauthenticated callers — so a members-gated broadcast that reached us
   * via a WebSub push is announced once and then never seen again, freezing its
   * row at whatever status the push carried. `videos.list` has no such blind
   * spot: it returns the full `liveStreamingDetails` for a members-only video
   * when asked by id. This is the reconciliation path for any row the playlist
   * can no longer see (see apps/worker/src/lib/reconcile-stale-scheduled.ts).
   *
   * Cost (units): ceil(N/50) videos.list — the same 1 unit per 50 ids as every
   * other batched call here.
   *
   * Ids that come back absent (deleted, privated, region-blocked) are simply
   * missing from the result, as are non-livestream uploads that `mapVideo`
   * rejects. Callers must diff against what they asked for rather than expect
   * a 1:1 mapping.
   */
  async fetchStreamsByVideoIds(
    videoIds: string[],
    options: { signal?: AbortSignal; expectedChannelId?: string; requirePublicEmbedding?: boolean; onDispatch?: () => void } = {},
  ): Promise<PlatformStream[]> {
    const out: PlatformStream[] = [];
    const signal = options.signal;
    for (let i = 0; i < videoIds.length; i += 50) {
      const batch = videoIds.slice(i, i + 50);
      if (batch.length === 0) continue;
      const url = this.buildUrl('/videos', {
        id: batch.join(','),
        part: 'snippet,liveStreamingDetails,status',
      });
      const data = await this.callJson<YtVideoListResponse>(url, 'videos.list', signal, undefined, options.onDispatch);
      for (const v of data.items ?? []) {
        if (options.expectedChannelId && v.snippet?.channelId!==options.expectedChannelId) throw new PlatformError('YouTube broadcast channel mismatch');
        if (options.requirePublicEmbedding && (v.status?.privacyStatus!=='public' || v.status?.embeddable!==true)) continue;
        const mapped = mapVideo(v);
        if (mapped) out.push(mapped);
      }
    }
    return out;
  }

  /**
   * One page of the channel's members-only playlist (`UUMO…`): one playlistItems.list call, 1 unit.
   *
   * Charged like `fetchStreamsByVideoIds`, through the client's installed admission (the singleton's strict
   * background admission, bucket 'ordinary'). No units callback is passed. Admission debits before dispatch, so a
   * 404 or 403 still costs the unit.
   *
   * - A channel id that is not a UC id, or a pageToken that is not 1..256 characters of [A-Za-z0-9_-], throws
   *   PlatformError 'bad_request' before admission, so no unit is spent.
   * - 404 (any reason) and 403 playlistItemsNotAccessible resolve `{ noMembers: true, reason }`.
   * - Every other error is rethrown unchanged: quota_exceeded, rate_limited, other unauthorized, bad_request,
   *   transport_unhealthy, an uncoded PlatformError (5xx), and any non-PlatformError (an unknown admission outcome).
   * - A malformed 200 body throws PlatformError('YouTube returned an invalid members page') with no code, so the
   *   caller writes nothing.
   */
  async fetchMembersPage(
    platformChannelId: string,
    options: { pageToken?: string; signal?: AbortSignal; onDispatch?: () => void } = {},
  ): Promise<YouTubeMembersPage> {
    const playlistId = youtubeMembersPlaylistId(platformChannelId);
    if (!playlistId) throw new PlatformError('YouTube members page needs a UC channel id', undefined, 'bad_request');
    const { pageToken } = options;
    if (pageToken !== undefined && !isYouTubeMembersPageToken(pageToken)) {
      throw new PlatformError('YouTube members page token is malformed', undefined, 'bad_request');
    }
    const params: Record<string, string> = {
      playlistId,
      part: 'contentDetails',
      maxResults: String(MEMBERS_PAGE_SIZE),
      fields: MEMBERS_PAGE_FIELDS,
    };
    if (pageToken !== undefined) params.pageToken = pageToken;
    const url = this.buildUrl('/playlistItems', params);
    let body: unknown;
    try {
      body = await this.callJson<unknown>(url, 'playlistItems.list', options.signal, undefined, options.onDispatch);
    } catch (err) {
      const reason = membersAbsentReason(err);
      if (reason) return { noMembers: true, reason };
      throw err;
    }
    return parseMembersPage(body);
  }

  /**
   * The status of up to 50 videos: one videos.list part=status call, 1 unit, charged like `fetchMembersPage` through
   * the client's installed admission (bucket 'ordinary'). Used by the archive-availability lane.
   *
   * - An empty list, more than 50 ids, a duplicate, or an id that is not 11 characters of [A-Za-z0-9_-] throws
   *   PlatformError 'bad_request' before admission, so no unit is spent.
   * - Every provider error is rethrown unchanged (quota_exceeded, rate_limited, unauthorized, transport_unhealthy,
   *   an uncoded 5xx, or a non-PlatformError for an unknown admission outcome).
   * - A 200 body with an id that was not requested, a duplicate item, or a field of the wrong type throws
   *   PlatformError('YouTube returned an invalid video status page') with no code, so the caller writes nothing.
   */
  async fetchVideoStatuses(
    videoIds: readonly string[],
    options: { signal?: AbortSignal; onDispatch?: () => void } = {},
  ): Promise<YouTubeVideoStatusPage> {
    if (!Array.isArray(videoIds) || videoIds.length === 0 || videoIds.length > VIDEO_STATUS_BATCH
      || videoIds.some((id) => typeof id !== 'string' || !MEMBERS_VIDEO_ID.test(id)) || new Set(videoIds).size !== videoIds.length) {
      throw new PlatformError('YouTube video status ids are malformed', undefined, 'bad_request');
    }
    const url = this.buildUrl('/videos', { part: 'status', id: videoIds.join(','), fields: VIDEO_STATUS_FIELDS });
    const body = await this.callJson<unknown>(url, 'videos.list', options.signal, undefined, options.onDispatch);
    return parseVideoStatusPage(body, new Set(videoIds));
  }

  /**
   * Batch-fetch channel profiles (title, avatar, uploads playlist).
   *
   * `channels.list` accepts up to 50 comma-separated ids for a single unit,
   * so refreshing avatars for the whole clip-channel roster costs ~4 units.
   * Cheaper than `fetchChannelSnapshot` (3 units EACH) because we don't want
   * the streams, just the profile.
   */
  async fetchChannelProfiles(
    channelIds: string[],
    options: {
      signal?: AbortSignal;
      beforeRequest?: (units: number) => Promise<void>;
    } = {},
  ): Promise<Map<string, YouTubeChannelProfile>> {
    const out = new Map<string, YouTubeChannelProfile>();
    const signal = options.signal;
    for (let i = 0; i < channelIds.length; i += 50) {
      const batch = channelIds.slice(i, i + 50);
      if (batch.length === 0) continue;
      const url = this.buildUrl('/channels', {
        id: batch.join(','),
        part: 'snippet,contentDetails',
      });
      const data = await this.callJson<YtChannelListResponse>(
        url,
        'channels.list',
        signal,
        options.beforeRequest,
      );
      for (const ch of data.items ?? []) {
        if (!ch.id) continue;
        out.set(ch.id, {
          channelId: ch.id,
          title: ch.snippet?.title ?? null,
          description: ch.snippet?.description ?? null,
          avatarUrl: pickThumbnail(ch.snippet?.thumbnails),
          uploadsPlaylistId: ch.contentDetails?.relatedPlaylists?.uploads ?? null,
        });
      }
    }
    return out;
  }

  /**
   * `search.list` — **100 units per call**, 50 results per page.
   *
   * The only expensive call in the adapter, and the only reason it exists is
   * clip-channel discovery: there is no other API path to "videos that
   * mention X" since `relatedToVideoId` was removed in 2023. Never call this
   * from a poll loop; 33 queries an hour would exceed the entire daily
   * ceiling.
   *
   * `maxPages` is a hard stop, so a caller can bound spend to
   * `maxPages × 100` units up front.
   */
  async searchVideos(
    query: string,
    options: {
      maxPages?: number;
      publishedAfter?: Date;
      /**
       * `relevance` (the API default) surfaces the channels that best match
       * the query; `date` surfaces whoever posted most recently, which for
       * channel DISCOVERY is close to random sampling. Default relevance.
       */
      order?: 'relevance' | 'date' | 'viewCount';
      /** BCP-47 hint. Biases results toward that language's content. */
      relevanceLanguage?: string;
      signal?: AbortSignal;
      beforeRequest?: (units: number) => Promise<void>;
    } = {},
  ): Promise<YouTubeSearchHit[]> {
    const maxPages = Math.max(1, Math.min(options.maxPages ?? 1, 10));
    const signal = options.signal;
    const out: YouTubeSearchHit[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < maxPages; page += 1) {
      const params: Record<string, string> = {
        q: query,
        part: 'snippet',
        type: 'video',
        order: options.order ?? 'relevance',
        maxResults: '50',
      };
      if (options.relevanceLanguage) params.relevanceLanguage = options.relevanceLanguage;
      if (options.publishedAfter) params.publishedAfter = options.publishedAfter.toISOString();
      if (pageToken) params.pageToken = pageToken;
      const url = this.buildUrl('/search', params);
      const data = await this.callJson<YtSearchListResponse>(
        url,
        'search.list',
        signal,
        options.beforeRequest,
      );
      for (const item of data.items ?? []) {
        const videoId = item.id?.videoId;
        const channelId = item.snippet?.channelId;
        if (!videoId || !channelId) continue;
        out.push({
          videoId,
          channelId,
          channelTitle: item.snippet?.channelTitle ?? null,
          title: item.snippet?.title ?? '',
          // Search snippets are TRUNCATED — never parse a licence out of
          // this. It is only good enough to decide whether a channel is worth
          // a real fetchUploads pass.
          descriptionSnippet: item.snippet?.description ?? null,
          publishedAt: item.snippet?.publishedAt ?? null,
        });
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    return out;
  }

  // ───────────────────────────────────────────────────────────────────────
  // fetchPlaylist — public/unlisted YouTube playlist import
  // ───────────────────────────────────────────────────────────────────────

  async fetchPlaylist(
    input: string,
    options: { maxVideos?: number; signal?: AbortSignal } = {},
  ): Promise<YouTubePlaylistSnapshot> {
    const playlistId = parsePlaylistInput(input);
    const maxVideos = Math.max(1, Math.min(options.maxVideos ?? 200, 200));
    const signal = options.signal;

    const metaUrl = this.buildUrl('/playlists', {
      id: playlistId,
      part: 'snippet',
      maxResults: '1',
    });
    const meta = await this.callJson<YtPlaylistListResponse>(metaUrl, 'playlists.list', signal);
    if (!Array.isArray(meta.items) && !(meta.items === undefined && meta.pageInfo?.totalResults === 0)) {
      throw new PlatformError('YouTube returned incomplete playlist metadata');
    }
    const metadataItems = meta.items ?? [];
    if (metadataItems.length === 0 && (meta.pageInfo?.totalResults ?? 0) > 0) {
      throw new PlatformError('YouTube returned incomplete playlist metadata');
    }
    if (metadataItems.length === 0) {
      throw new PlatformError(`YouTube playlist not found: ${playlistId}`, undefined, 'not_found');
    }

    const playlist = metadataItems[0];
    if (metadataItems.length !== 1 || !playlist || typeof playlist !== 'object' || playlist.id !== playlistId) {
      throw new PlatformError('YouTube returned incomplete playlist metadata');
    }

    const videos: YouTubePlaylistVideo[] = [];
    const seenTokens = new Set<string>();
    const maxPages = Math.ceil(maxVideos / 50);
    let pages = 0;
    let pageToken: string | undefined;
    while (videos.length < maxVideos) {
      signal?.throwIfAborted();
      if (pages++ >= maxPages) throw new PlatformError('YouTube returned an incomplete playlist snapshot');
      const params: Record<string, string> = {
        playlistId,
        part: 'snippet,contentDetails',
        maxResults: String(Math.min(50, maxVideos - videos.length)),
      };
      if (pageToken) params.pageToken = pageToken;
      const pageUrl = this.buildUrl('/playlistItems', params);
      const page = await this.callJson<YtPlaylistItemsResponse>(pageUrl, 'playlistItems.list', signal);
      const pageItems = Array.isArray(page.items) ? page.items
        : page.items === undefined && page.pageInfo?.totalResults === 0 ? [] : null;
      if (!pageItems) {
        throw new PlatformError('YouTube returned an incomplete playlist snapshot');
      }
      for (const item of pageItems) {
        if (!item || typeof item !== 'object') throw new PlatformError('YouTube returned an incomplete playlist snapshot');
        const videoId = item.contentDetails?.videoId ?? item.snippet?.resourceId?.videoId;
        if (typeof videoId !== 'string' || !videoId) throw new PlatformError('YouTube returned an incomplete playlist snapshot');
        videos.push({
          videoId,
          title: item.snippet?.title ?? null,
          thumbnailUrl: pickThumbnail(item.snippet?.thumbnails),
          position: item.snippet?.position ?? videos.length,
        });
        if (videos.length >= maxVideos) break;
      }
      // The configured prefix cap is authoritative even when more pages exist.
      if (videos.length >= maxVideos) break;
      if (!page.nextPageToken) {
        if (page.pageInfo?.totalResults !== undefined &&
            (!Number.isSafeInteger(page.pageInfo.totalResults) || page.pageInfo.totalResults < 0 || videos.length < page.pageInfo.totalResults)) {
          throw new PlatformError('YouTube returned an incomplete playlist snapshot');
        }
        break;
      }
      if (!pageItems.length || seenTokens.has(page.nextPageToken)) throw new PlatformError('YouTube returned an incomplete playlist snapshot');
      seenTokens.add(page.nextPageToken);
      pageToken = page.nextPageToken;
    }

    return {
      playlistId,
      title: playlist.snippet?.title ?? null,
      videos,
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // fetchChannelPlaylists — enumerate playlists curated by a channel
  // ───────────────────────────────────────────────────────────────────────

  /**
   * Return the public playlists a channel has created — *not* the auto-generated
   * "uploads" / "liked videos" lists. Those are reachable only via the channel's
   * `contentDetails.relatedPlaylists` and the "liked" one needs OAuth, so
   * `playlists.list?channelId=…` is naturally limited to curator-authored
   * playlists, which is what we want for the channel page tab.
   *
   * Cost: 1 unit per page (50 playlists each). Most channels return in 1 page.
   *
   * The page walk is bounded twice over. Unlike fetchPlaylist, which stops at
   * `maxVideos`, this loop's only exit used to be YouTube declining to send a
   * nextPageToken — so a cyclic or sticky token would spin here forever at
   * full request rate, burning a quota unit per iteration with nothing logged.
   * MAX_PLAYLIST_PAGES caps the walk and the seen-token set catches a cycle on
   * its first repeat.
   */
  async fetchChannelPlaylists(
    channelId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<YouTubeChannelPlaylist[]> {
    const signal = options.signal;
    const out: YouTubeChannelPlaylist[] = [];
    const seenPlaylistIds = new Set<string>();
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    let pages = 0;
    do {
      signal?.throwIfAborted();
      if (pages >= MAX_PLAYLIST_PAGES) {
        throw new PlatformError(
          `YouTube playlists.list exceeded ${MAX_PLAYLIST_PAGES} pages for channel ${channelId} — refusing to keep paging`,
        );
      }
      pages += 1;
      const params: Record<string, string> = {
        channelId,
        part: 'snippet,contentDetails',
        maxResults: '50',
      };
      if (pageToken) params.pageToken = pageToken;
      const url = this.buildUrl('/playlists', params);
      const data = await this.callJson<YtPlaylistListResponse>(url, 'playlists.list', signal);
      const pageItems = Array.isArray(data.items) ? data.items
        : data.items === undefined && data.pageInfo?.totalResults === 0 ? [] : null;
      if (!pageItems) throw new PlatformError('YouTube returned an incomplete channel playlist listing');
      for (const item of pageItems) {
        if (!item || typeof item !== 'object') throw new PlatformError('YouTube returned an incomplete channel playlist listing');
        const title = item.snippet?.title;
        if (typeof item.id !== 'string' || !item.id || typeof title !== 'string' || !title) throw new PlatformError('YouTube returned an incomplete channel playlist listing');
        if (seenPlaylistIds.has(item.id)) throw new PlatformError('YouTube returned duplicate channel playlist identities');
        seenPlaylistIds.add(item.id);
        out.push({
          playlistId: item.id,
          title,
          description: item.snippet?.description ?? null,
          thumbnailUrl: pickThumbnail(item.snippet?.thumbnails),
          itemCount: item.contentDetails?.itemCount ?? 0,
        });
      }
      if (!data.nextPageToken) {
        if (data.pageInfo?.totalResults !== undefined &&
            (!Number.isSafeInteger(data.pageInfo.totalResults) || data.pageInfo.totalResults < 0 || out.length < data.pageInfo.totalResults)) {
          throw new PlatformError('YouTube returned an incomplete channel playlist listing');
        }
        break;
      }
      if (!pageItems.length) throw new PlatformError('YouTube returned an incomplete channel playlist listing');
      if (seenTokens.has(data.nextPageToken)) {
        throw new PlatformError(
          `YouTube playlists.list returned a repeated pageToken for channel ${channelId} — pagination is cycling`,
        );
      }
      seenTokens.add(data.nextPageToken);
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  private buildUrl(path: string, params: Record<string, string>): URL {
    return this.client.buildUrl(path, params);
  }

  private async callJson<T>(
    url: URL,
    op: QuotaOp,
    signal?: AbortSignal,
    beforeRequest?: (units: number) => Promise<void>,
    onDispatch?: () => void,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (beforeRequest) await beforeRequest(YT_OP_COST[op]);
    return this.client.callJson<T>(url, op, signal, undefined, onDispatch);
  }
}
