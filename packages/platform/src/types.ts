/**
 * Shared types for platform adapters. The web app and the worker both depend
 * on this module; do NOT import from @tsukimi/db here (this package must
 * remain DB-agnostic so it can be tested in isolation).
 */

export type Platform = 'youtube' | 'twitch';

export type StreamStatus = 'scheduled' | 'live' | 'ended';

export interface ResolvedChannel {
  platform: Platform;
  /** Platform-stable ID. YouTube: `UCxxxxxxxxxxxxxxxxxxxxxx`. Twitch: numeric user_id. */
  platformChannelId: string;
  /** User-facing handle (e.g. `@AZKi_VSpo`). Optional — Twitch always has one, YouTube usually does. */
  handle: string | null;
  displayName: string;
  description: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  country: string | null;
}

export interface PlatformStream {
  /** Stable per-platform video/broadcast ID. */
  platformVideoId: string;
  /** Twitch's exact broadcast identity; distinct from a playable archive ID. */
  broadcastId?: string | null;
  title: string;
  description: string | null;
  status: StreamStatus;
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  isMembersOnly: boolean;
  /**
   * Whether a watchable archive/VOD is expected to exist for this broadcast.
   * - YouTube: always true. Live broadcasts that ended remain available as
   *   videos via liveStreamingDetails.
   * - Twitch live: true when the live stream correlates with an entry in
   *   helix/videos?type=archive via stream_id. False means no matching
   *   archive is available yet (possibly delayed or archiving disabled).
   * - Twitch past VODs: always true (they are VODs by definition).
   * - Legacy Twitch schedule placeholders: false. Current adapter builds no
   *   longer emit these non-watchable rows.
   *
   * Persisted on stream.has_archive and read by the past-streams UI to
   * skip un-archived rows.
   */
  hasArchive: boolean;
  /**
   * Upstream-provided category name (e.g. "Apex Legends", "Just Chatting"
   * from Twitch). YouTube's API does not expose a comparable signal at a
   * useful granularity for VTuber broadcasts (everything resolves to
   * `Gaming` or `Entertainment`), so YouTube adapters always set this to
   * null and rely on the title-keyword classifier downstream.
   */
  gameNameRaw: string | null;
}

export interface ChannelSnapshot {
  /** Channel-level fields that may have changed (avatar, name) — caller decides whether to apply. */
  channel: Pick<ResolvedChannel, 'displayName' | 'avatarUrl' | 'bannerUrl' | 'description'> & {
    /** Verified login, used for live Twitch playback even before a VOD exists. */
    handle?: string | null;
  };
  /** Streams discovered in this snapshot. The caller dedupes by platformVideoId. */
  streams: PlatformStream[];
}

export interface ChannelCursor {
  /** Last poll timestamp. Adapters can use this to throttle expensive calls. */
  lastPolledAt: Date | null;
  /** Adapter-specific opaque state, e.g. YouTube uploads-playlist etag. */
  opaque?: Record<string, unknown>;
}

export interface FetchChannelSnapshotOptions {
  /** Permanent live destinations must not auto-embed restricted broadcasts. */
  requirePublicEmbedding?: boolean;
  /** Optional abort signal — adapters MUST forward this to every fetch() call. */
  signal?: AbortSignal;
  /**
   * Called as each request is handed to fetch, past its admission. One call makes several
   * requests, and a request refused before it left can fail just like one the
   * provider answered, so a caller that has to know whether anything was paid
   * for cannot tell from how the call ended. YouTube only.
   */
  onDispatch?: () => void;
}

export interface PlatformAdapter {
  readonly name: Platform;
  /** Parse a user-pasted URL or handle into a canonical channel reference. */
  resolveChannel(input: string, options?: Pick<FetchChannelSnapshotOptions, 'onDispatch'>): Promise<ResolvedChannel>;
  /** Fetch the current snapshot of a channel: live stream, upcoming, recent past. */
  fetchChannelSnapshot(
    platformChannelId: string,
    cursor: ChannelCursor,
    options?: FetchChannelSnapshotOptions,
  ): Promise<ChannelSnapshot>;
}

/**
 * `bad_request` means the *input* is permanently unacceptable to the upstream
 * API — a malformed id, not a transient failure. Callers should treat it like
 * `not_found` (retire the record) rather than retrying it forever: a stored
 * playlist id that 400s will 400 on every run until something removes it.
 */
export type PlatformErrorCode =
  | 'not_found'
  | 'bad_request'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'transport_unhealthy'
  | 'unauthorized'
  | 'unknown';

export class PlatformError extends Error {
  override readonly cause: unknown;
  readonly code?: PlatformErrorCode;
  constructor(
    message: string,
    cause?: unknown,
    code?: PlatformErrorCode,
  ) {
    super(message);
    this.name = 'PlatformError';
    this.cause = cause;
    this.code = code;
  }
}
