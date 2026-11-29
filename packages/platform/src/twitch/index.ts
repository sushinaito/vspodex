/**
 * Twitch Helix API adapter. Uses the app-credentials OAuth flow: the adapter
 * exchanges client_id+client_secret for an app access token at startup and
 * caches it until expiry. No user-level Twitch login is required because the
 * product only reads public broadcast data.
 *
 * Twitch has no published quota in the YouTube sense; the API enforces a
 * per-client rate limit of 800 points/minute (most endpoints cost 1 point).
 * The adapter throws PlatformError(code='rate_limited') on 429.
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

const HELIX = 'https://api.twitch.tv/helix';
const OAUTH = 'https://id.twitch.tv/oauth2/token';

/**
 * Older adapter builds persisted Twitch schedule segments as synthetic
 * `schedule:<segment id>` rows. They are not watchable video ids, so the
 * current adapter no longer creates them; the convention stays centralized
 * here while ingest, visibility, and cleanup retire legacy rows.
 */
export const TWITCH_SCHEDULE_PLACEHOLDER_PREFIX = 'schedule:';

/** True for a synthetic Twitch schedule id written by an older adapter. */
export function isTwitchSchedulePlaceholder(platformVideoId: string): boolean {
  return platformVideoId.startsWith(TWITCH_SCHEDULE_PLACEHOLDER_PREFIX);
}

type TwitchRequestObserver = (kind: 'oauth' | 'helix') => void;

interface TwitchAdapterOptions {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  /** One logical API call: token exchange, optional 401 retry and body read. */
  requestTimeoutMs?: number;
}

/** A cached reset suppresses dispatch; it is not a new provider observation. */
export class TwitchCooldownError extends PlatformError {
  constructor(readonly resetAt: number) {
    super('Twitch rate limited until reset', null, 'rate_limited');
    this.name = 'TwitchCooldownError';
  }
}

export class TwitchAdapter implements PlatformAdapter {
  readonly name = 'twitch' as const;
  private token: { access: string; expiresAt: number } | null = null;
  private readonly fetchImpl: typeof fetch;
  private rateLimitResetAt = 0;

  constructor(private readonly opts: TwitchAdapterOptions) {
    if (!opts.clientId || !opts.clientSecret) {
      throw new Error('TwitchAdapter requires clientId and clientSecret');
    }
    const timeout = opts.requestTimeoutMs ?? 30_000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw new RangeError('TwitchAdapter requestTimeoutMs must be a positive timer delay');
    }
    // See YouTubeAdapter for why we bind to globalThis.
    this.fetchImpl = opts.fetch ?? fetch.bind(globalThis);
  }

  async resolveChannel(input: string): Promise<ResolvedChannel> {
    const login = parseTwitchLogin(input.trim());
    const url = new URL(`${HELIX}/users`);
    url.searchParams.set('login', login);
    const data = await this.callJson<HelixUsersResponse>(url);
    const u = data.data?.[0];
    if (!u) {
      throw new PlatformError(`Twitch user not found: ${login}`, undefined, 'not_found');
    }
    return {
      platform: 'twitch',
      platformChannelId: u.id,
      handle: u.login,
      displayName: u.display_name,
      description: u.description || null,
      avatarUrl: u.profile_image_url || null,
      bannerUrl: u.offline_image_url || null,
      country: null,
    };
  }

  /** Live-only resolution: one filtered request, no VOD dependency. */
  async fetchLiveByAccounts(accounts: { key: string; handle: string | null }[], signal?: AbortSignal, onRequest?: TwitchRequestObserver) {
    if (!accounts.length) return [];
    if (accounts.length>100) throw new Error('Twitch live batch exceeds 100 accounts');
    const url = new URL(`${HELIX}/streams`);
    url.searchParams.set('first','100');
    for (const account of accounts) {
      if (/^\d+$/.test(account.key)) url.searchParams.append('user_id',account.key);
      else if (/^[a-zA-Z0-9_]{1,25}$/.test(account.handle ?? account.key)) {
        url.searchParams.append('user_login',account.handle ?? account.key);
      } else throw new Error('Invalid Twitch account');
    }
    const data = await this.callJson<HelixStreamsResponse>(url,signal,onRequest);
    if (!Array.isArray(data.data) || data.data.length>100) throw new Error('Twitch live response is incomplete');
    return data.data.map(s => {
      if (!s.id || !s.user_id || !s.user_login || s.type!=='live' || !Number.isFinite(Date.parse(s.started_at))) {
        throw new Error('Twitch live identity/start missing');
      }
      return { accountId: s.user_id, handle: s.user_login, stream: {
        platformVideoId:s.id,broadcastId:s.id,title:s.title ?? '',description:null,status:'live' as const,
        scheduledStartAt:null,actualStartAt:new Date(s.started_at),actualEndAt:null,
        thumbnailUrl:pickLiveThumbnail(s),concurrentViewers:s.viewer_count ?? null,
        isMembersOnly:false,hasArchive:false,gameNameRaw:s.game_name ?? null,
      } satisfies PlatformStream };
    });
  }

  /** Only called for a known prior broadcast. Never blocks channel playback. */
  async fetchArchivesByAccount(accountId: string, signal?: AbortSignal, onRequest?: TwitchRequestObserver): Promise<PlatformStream[]> {
    if (!/^\d+$/.test(accountId)) throw new Error('A stable Twitch account ID is required for archive matching');
    const url = new URL(`${HELIX}/videos`);
    url.searchParams.set('user_id',accountId);
    url.searchParams.set('type','archive');
    url.searchParams.set('first','5');
    const data = await this.callJson<HelixVideosResponse>(url,signal,onRequest);
    if (!Array.isArray(data.data) || data.data.length>5) throw new Error('Twitch archive response is incomplete');
    return data.data.map(v => {
      if (v.user_id!==accountId || !v.id || !Number.isFinite(Date.parse(v.created_at))) throw new Error('Twitch archive identity/start mismatch');
      const start = new Date(v.created_at);
      const duration = parseTwitchDuration(v.duration);
      const thumbnail = v.thumbnail_url?.replace('%{width}','1280').replace('%{height}','720');
      return {
        platformVideoId:v.id,broadcastId:v.stream_id ?? null,title:v.title ?? '',description:null,
        status:'ended',scheduledStartAt:null,actualStartAt:start,
        actualEndAt:duration ? new Date(start.getTime()+duration*1000) : null,
        thumbnailUrl:thumbnail && !isTwitchPlaceholder(thumbnail) ? thumbnail : null,
        concurrentViewers:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null,
      };
    });
  }

  async fetchChannelSnapshot(
    platformChannelId: string,
    _cursor: ChannelCursor,
    options?: FetchChannelSnapshotOptions,
  ): Promise<ChannelSnapshot> {
    const signal = options?.signal;
    // Channel info (display_name, profile_image_url, etc.)
    const userUrl = new URL(`${HELIX}/users`);
    userUrl.searchParams.set('id', platformChannelId);
    const userData = await this.callJson<HelixUsersResponse>(userUrl, signal);
    const user = userData.data?.[0];
    if (!user) {
      throw new PlatformError(`Twitch user ${platformChannelId} not found`, undefined, 'not_found');
    }

    // Live status
    const streamUrl = new URL(`${HELIX}/streams`);
    streamUrl.searchParams.set('user_id', platformChannelId);
    const liveData = await this.callJson<HelixStreamsResponse>(streamUrl, signal);

    // Recent VODs (past broadcasts)
    const vodUrl = new URL(`${HELIX}/videos`);
    vodUrl.searchParams.set('user_id', platformChannelId);
    vodUrl.searchParams.set('type', 'archive');
    vodUrl.searchParams.set('first', '5');
    const vodData = await this.callJson<HelixVideosResponse>(vodUrl, signal);

    const liveStreams = liveData.data ?? [];
    const archives = vodData.data ?? [];

    // A broadcast id is not a playable video id. Use Helix's exact archive
    // relationship; timestamps/titles can differ or match a different stream.
    // With no published archive yet, channel playback still works while live.
    const archiveByLiveStreamId = new Map<string, HelixVideo>();
    for (const live of liveStreams) {
      const archive = archives.find(
        (video) => video.user_id === live.user_id && video.stream_id === live.id,
      );
      if (archive) archiveByLiveStreamId.set(live.id, archive);
    }
    const consumedArchiveIds = new Set(
      Array.from(archiveByLiveStreamId.values()).map((v) => v.id),
    );

    const streams: PlatformStream[] = [];

    // Live (Twitch only ever has one active broadcast per channel)
    for (const s of liveStreams) {
      const archive = archiveByLiveStreamId.get(s.id);
      streams.push({
        platformVideoId: archive?.id ?? s.id,
        broadcastId: s.id,
        title: s.title || '',
        description: null,
        status: 'live',
        scheduledStartAt: null,
        actualStartAt: new Date(s.started_at),
        actualEndAt: null,
        // For freshly-started broadcasts Twitch's API can return its
        // `vod-secure.twitch.tv/_404/404_processing_*.png` placeholder, which
        // is auth-gated (403 for anyone not logged into Twitch) — i.e. a broken
        // image card for our viewers. Detect that and fall back to the
        // canonical live_user_<login> URL, which Twitch keeps fresh while the
        // broadcaster is on-air.
        thumbnailUrl: pickLiveThumbnail(s),
        concurrentViewers: typeof s.viewer_count === 'number' ? s.viewer_count : null,
        isMembersOnly: false,
        // Channels with VOD archiving disabled never appear in helix/videos.
        // Without the correlation we'd persist this with the ephemeral stream-id
        // and, on stream end, leave a dead-link row in the past-streams tab.
        // Flag it so the past-streams query can skip un-archived broadcasts.
        // The flag self-corrects on subsequent polls if the VOD shows up late.
        hasArchive: !!archive,
        gameNameRaw: s.game_name?.trim() || null,
      });
    }

    // Past VODs — skip the ones already represented by a live broadcast above.
    for (const v of archives) {
      if (consumedArchiveIds.has(v.id)) continue;
      const created = new Date(v.created_at);
      const durSec = parseTwitchDuration(v.duration);
      // Same /_404/ placeholder leak as live streams (especially for VODs that
      // haven't been processed yet). No live_user fallback for VODs, so just
      // null it out and let the card show its own "no preview" state.
      const rawVodThumb = v.thumbnail_url
        ? v.thumbnail_url.replace('%{width}', '1280').replace('%{height}', '720')
        : null;
      streams.push({
        platformVideoId: v.id,
        broadcastId: v.stream_id ?? null,
        title: v.title || '',
        description: v.description || null,
        status: 'ended',
        scheduledStartAt: null,
        actualStartAt: created,
        actualEndAt: durSec ? new Date(created.getTime() + durSec * 1000) : null,
        thumbnailUrl: rawVodThumb && !isTwitchPlaceholder(rawVodThumb) ? rawVodThumb : null,
        concurrentViewers: null,
        isMembersOnly: false,
        // The row is sourced from helix/videos, so it is itself the archive.
        hasArchive: true,
        // helix/videos doesn't expose category info on archives, only on live
        // helix/streams. The classifier will fall back to title regex for VODs.
        gameNameRaw: null,
      });
    }

    return {
      channel: {
        handle: user.login,
        displayName: user.display_name,
        avatarUrl: user.profile_image_url || null,
        bannerUrl: user.offline_image_url || null,
        description: user.description || null,
      },
      streams,
    };
  }

  /**
   * Paginate every retained VOD for a channel. Used by the backfill CLI to
   * cross-reference DB rows against the channel's actual archive set: any
   * ended-status Twitch row whose platformVideoId is NOT in this list either
   * (a) was never archived because the channel had VOD archiving disabled,
   * or (b) was archived but its VOD has since aged out of Twitch's retention
   * window. Either way it's un-watchable now, so the past-streams UI should
   * skip it.
   *
   * Twitch retains VODs 14 days for all users, 60 days for affiliates+, and
   * indefinitely for partners with sub-storage perks (until manually
   * deleted). Pagination uses helix/videos' standard `pagination.cursor`.
   */
  async fetchArchiveVideoIds(
    platformChannelId: string,
    options?: { signal?: AbortSignal; maxPages?: number },
  ): Promise<string[]> {
    const ids: string[] = [];
    const maxPages = options?.maxPages ?? 50; // 50 × 100 = up to 5000 VODs/channel
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const url = new URL(`${HELIX}/videos`);
      url.searchParams.set('user_id', platformChannelId);
      url.searchParams.set('type', 'archive');
      url.searchParams.set('first', '100');
      if (cursor) url.searchParams.set('after', cursor);
      const data = await this.callJson<HelixVideosResponse>(url, options?.signal);
      for (const v of data.data ?? []) {
        if (v.id) ids.push(v.id);
      }
      cursor = data.pagination?.cursor ?? null;
      if (!cursor || (data.data?.length ?? 0) === 0) break;
    }
    return ids;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Internals
  // ───────────────────────────────────────────────────────────────────────

  private async getToken(signal?: AbortSignal, onRequest?: TwitchRequestObserver): Promise<string> {
    const now = Date.now();
    if (this.token && this.token.expiresAt - 60_000 > now) {
      return this.token.access;
    }
    const body = new URLSearchParams({
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
      grant_type: 'client_credentials',
    });
    signal?.throwIfAborted();
    onRequest?.('oauth');
    const res = await this.fetchImpl(OAUTH, { method: 'POST', body, signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new PlatformError(`Twitch token exchange failed: ${res.status} ${text}`, undefined, 'unauthorized');
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = {
      access: json.access_token,
      expiresAt: now + json.expires_in * 1000,
    };
    return this.token.access;
  }

  /**
   * Category lookup by exact name — Helix `GET /games?name=…`, up to 100
   * names per call. Twitch matches the name case-insensitively but otherwise
   * verbatim, so "Apex Legends" hits and "APEX" does not; callers fall back
   * to {@link searchCategories} for the misses. Returns only the games Twitch
   * knows, in Twitch's order.
   */
  async getGamesByName(names: string[], signal?: AbortSignal): Promise<HelixGame[]> {
    const out: HelixGame[] = [];
    for (let i = 0; i < names.length; i += 100) {
      const url = new URL(`${HELIX}/games`);
      for (const n of names.slice(i, i + 100)) url.searchParams.append('name', n);
      const data = await this.callJson<HelixGamesResponse>(url, signal);
      out.push(...(data.data ?? []));
    }
    return out;
  }

  /** Fuzzy category search — Helix `GET /search/categories`. Top 20 hits. */
  async searchCategories(query: string, signal?: AbortSignal): Promise<HelixGame[]> {
    const url = new URL(`${HELIX}/search/categories`);
    url.searchParams.set('query', query);
    url.searchParams.set('first', '20');
    const data = await this.callJson<HelixGamesResponse>(url, signal);
    return data.data ?? [];
  }

  private async callJson<T>(url: URL, signal?: AbortSignal, onRequest?: TwitchRequestObserver): Promise<T> {
    // The daemon's lifetime signal is not a timeout. Reuse ONE deadline
    // through token acquisition, the existing 401 retry and body consumption.
    // A caller's shorter deadline (the poller's 25s) still wins.
    const deadline = AbortSignal.timeout(this.opts.requestTimeoutMs ?? 30_000);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let res: Response;
    try {
      signal.throwIfAborted();
      if (Date.now() < this.rateLimitResetAt) throw new TwitchCooldownError(this.rateLimitResetAt);
      const token = await this.getToken(signal,onRequest);
      signal.throwIfAborted();
      onRequest?.('helix');
      res = await this.fetchImpl(url.toString(), {
        headers: {
          Authorization: `Bearer ${token}`,
          'Client-Id': this.opts.clientId,
        },
        signal,
      });
      if (res.status === 401) {
        // Token may have been revoked; clear and retry once.
        this.token = null;
        // Release the rejected response before opening the replacement request.
        await res.body?.cancel();
        signal.throwIfAborted();
        const retryToken = await this.getToken(signal,onRequest);
        signal.throwIfAborted();
        onRequest?.('helix');
        const retry = await this.fetchImpl(url.toString(), {
          headers: { Authorization: `Bearer ${retryToken}`, 'Client-Id': this.opts.clientId },
          signal,
        });
        if (retry.status === 200) return (await retry.json()) as T;
        res = retry;
      }
      if (res.status === 200) return (await res.json()) as T;
      if (res.status === 404) throw new PlatformError('Twitch resource not found', null, 'not_found');
      if (res.status === 429) {
        const reset = Number(res.headers.get('Ratelimit-Reset')) * 1000;
        if (Number.isFinite(reset) && reset > Date.now()) this.rateLimitResetAt = reset;
        await res.body?.cancel();
        throw new PlatformError('Twitch rate limited', null, 'rate_limited');
      }
      const text = await res.text().catch(() => '');
      throw new PlatformError(`Twitch API error ${res.status}: ${text}`);
    } catch (err) {
      if (
        signal.aborted || (err instanceof Error &&
        (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw new PlatformError('Twitch request aborted (timeout)', err, 'rate_limited');
      }
      throw err;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers — exported for tests
// ─────────────────────────────────────────────────────────────────────────────

export function parseTwitchLogin(input: string): string {
  const t = input.trim();
  if (/^[a-zA-Z0-9_]{3,25}$/.test(t)) return t.toLowerCase();
  try {
    const u = new URL(t);
    if (['http:', 'https:'].includes(u.protocol) &&
        (u.hostname === 'twitch.tv' || u.hostname.endsWith('.twitch.tv'))) {
      const segment = u.pathname.replace(/^\/+|\/+$/g, '').split('/')[0];
      if (segment) return segment.toLowerCase();
    }
  } catch {
    // fall through
  }
  throw new PlatformError(`Could not parse Twitch login from: ${input}`, undefined, 'not_found');
}

export function parseTwitchDuration(s: string): number | null {
  // Twitch returns durations like "3h45m12s" or "12m" or "30s"
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(s);
  if (!m) return null;
  const h = parseInt(m[1] ?? '0', 10);
  const min = parseInt(m[2] ?? '0', 10);
  const sec = parseInt(m[3] ?? '0', 10);
  return h * 3600 + min * 60 + sec;
}

/**
 * Twitch's "thumbnail not yet processed" placeholder URL pattern. This is
 * served auth-gated and will return 403 to anyone not logged into Twitch.
 * Treat any URL containing this segment as a missing thumbnail.
 */
function isTwitchPlaceholder(url: string): boolean {
  return /vod-secure\.twitch\.tv\/_404\//.test(url);
}

/**
 * Pick the best thumbnail URL for a live Twitch broadcast. The Helix API
 * sometimes returns the `_404/404_processing` placeholder for streams that
 * just started — fall back to the canonical `live_user_<login>` URL, which
 * Twitch keeps fresh while the broadcaster is on-air.
 */
function pickLiveThumbnail(s: { thumbnail_url?: string; user_login: string }): string | null {
  const filled = s.thumbnail_url
    ? s.thumbnail_url.replace('{width}', '1280').replace('{height}', '720')
    : null;
  if (filled && !isTwitchPlaceholder(filled)) return filled;
  if (s.user_login) {
    return `https://static-cdn.jtvnw.net/previews-ttv/live_user_${s.user_login}-1280x720.jpg`;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helix response types (subset)
// ─────────────────────────────────────────────────────────────────────────────

export interface HelixGame {
  id: string;
  name: string;
  /** URL template carrying `{width}x{height}`. */
  box_art_url: string;
  igdb_id?: string;
}
interface HelixGamesResponse {
  data?: HelixGame[];
}

interface HelixUser {
  id: string;
  login: string;
  display_name: string;
  description?: string;
  profile_image_url?: string;
  offline_image_url?: string;
}
interface HelixUsersResponse {
  data?: HelixUser[];
}
interface HelixStream {
  id: string;
  type?: string;
  user_id: string;
  user_login: string;
  title?: string;
  started_at: string;
  thumbnail_url?: string;
  viewer_count?: number;
  game_id?: string;
  game_name?: string;
}
interface HelixStreamsResponse {
  data?: HelixStream[];
}
interface HelixVideo {
  id: string;
  stream_id?: string | null;
  user_id: string;
  title?: string;
  description?: string;
  created_at: string;
  duration: string;
  thumbnail_url?: string;
}
interface HelixVideosResponse {
  data?: HelixVideo[];
  pagination?: { cursor?: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// Default singleton from env
// ─────────────────────────────────────────────────────────────────────────────

let _instance: TwitchAdapter | null = null;
export const twitchAdapter: PlatformAdapter & {
  fetchLiveByAccounts: TwitchAdapter['fetchLiveByAccounts'];
  fetchArchivesByAccount: TwitchAdapter['fetchArchivesByAccount'];
  fetchArchiveVideoIds: TwitchAdapter['fetchArchiveVideoIds'];
  getGamesByName: TwitchAdapter['getGamesByName'];
  searchCategories: TwitchAdapter['searchCategories'];
} = {
  name: 'twitch',
  fetchLiveByAccounts: (accounts, signal, onRequest) => getInstance().fetchLiveByAccounts(accounts,signal,onRequest),
  fetchArchivesByAccount: (id, signal, onRequest) => getInstance().fetchArchivesByAccount(id,signal,onRequest),
  resolveChannel: (input) => getInstance().resolveChannel(input),
  fetchChannelSnapshot: (id, cursor, options) => getInstance().fetchChannelSnapshot(id, cursor, options),
  fetchArchiveVideoIds: (id, options) => getInstance().fetchArchiveVideoIds(id, options),
  getGamesByName: (names, signal) => getInstance().getGamesByName(names, signal),
  searchCategories: (query, signal) => getInstance().searchCategories(query, signal),
};

function getInstance(): TwitchAdapter {
  if (_instance) return _instance;
  const id = process.env.TWITCH_CLIENT_ID;
  const secret = process.env.TWITCH_CLIENT_SECRET;
  if (!id || !secret) throw new Error('TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET must be set');
  _instance = new TwitchAdapter({ clientId: id, clientSecret: secret });
  return _instance;
}
