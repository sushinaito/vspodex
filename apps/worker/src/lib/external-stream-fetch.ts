/**
 * Single-poll for an approved external_streamer.
 *
 * When the classifier finds an APPROVED external_streamer URL/handle in a
 * host VSPO stream's description, we want to spawn a temporary 24h watch
 * page for that external talent's current stream — without adding their
 * channel to the regular poll loop.
 *
 * Supports both YouTube and Twitch external streamers, and identities that
 * broadcast on both (`external_streamer` primary + secondary slot). Per
 * detection the module snapshots the identity's slots Twitch-first — Helix
 * has no daily quota, so a live Twitch broadcast lets the metered YouTube
 * call be skipped — picks the most relevant video across them (live >
 * upcoming > most recent ended), and upserts it into `external_stream` with
 * an `expires_at` 24-36h in the future. Subsequent calls for the same
 * external_streamer short-circuit when a non-expired row already exists.
 *
 * Idempotency:
 *   - Pre-flight check on (external_streamer_id, expires_at > now()).
 *   - DB upsert on (platform, platform_video_id) — so two host streams
 *     mentioning the same external simultaneously still only create one
 *     external_stream row.
 *   - Every snapshot also ends this streamer's `live` rows the snapshot no
 *     longer reports as live (see {@link reconcileOrphanLiveRows}), so a
 *     Twitch broadcast that changed ids mid-life can't leave a second
 *     `live` row behind.
 *
 * Quota / rate-limit notes:
 *   - YouTube: each call costs ~3 quota units (channels.list +
 *     playlistItems.list + videos.list). Gated on quota mode: any mode other
 *     than 'normal' skips the call. The poll loop already throttles at 80%
 *     ('live-only') to protect live-stream discovery — the product — and a
 *     cosmetic temp watch page must never be the consumer that tips the day
 *     over 95% ('stop'). Routine days already sit at 68–79% of the ceiling,
 *     so the margin this respects is real; see
 *     docs/agent-context/youtube_quota_headroom_nearly_spent.md.
 *   - Per host stream, at most MAX_EXTERNALS_PER_STREAM externals are
 *     materialised (takeExternalSlots): a group event names a dozen-plus
 *     participants and each one is a snapshot call plus an external_stream
 *     row, for a chip strip that has no use for more than a handful of POVs.
 *   - Twitch: ~3-4 Helix points per call (users + streams + schedule +
 *     videos). Twitch's 800/min limit is enforced inside the adapter and
 *     no global quota tracker is needed for the volumes this code path
 *     produces. Twitch is therefore never gated on YouTube quota.
 */
import { sql, externalStreamOrderSql, externalLiveEnabled, requestExternalLive, type NativeExternalLiveQueue } from '@tsukimi/db';
import {
  youtubeAdapter,
  twitchAdapter,
  PlatformError,
  type PlatformStream,
} from '@tsukimi/platform';
import { db } from './db';
import { log } from './log';
import { getQuotaSnapshot, type ThrottleMode } from './quota';

type SupportedPlatform = 'youtube' | 'twitch';

const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set(['youtube', 'twitch']);

/**
 * Most external talents one host stream may materialise, across both the
 * URL-extraction pass and the LLM-linked pass of a classify tick.
 */
export const MAX_EXTERNALS_PER_STREAM = 8;

interface ExternalSlotClaim {
  /** Ids to materialise now — candidate order, deduped, within the cap. */
  ids: string[];
  /** Distinct candidates the cap turned away (already-taken ids excluded). */
  dropped: number;
}

/**
 * Take up to `max` slots for `candidates` out of a per-stream budget.
 *
 * `taken` is the stream's running set, threaded through both passes of the
 * tick so the cap is per STREAM, not per pass, and so a talent named both as
 * a URL and as a bare name is fired once. Candidate order is preserved: the
 * description leads with the people who matter, so the first mentions win.
 */
export function takeExternalSlots(
  candidates: Iterable<string>,
  taken: Set<string>,
  max: number = MAX_EXTERNALS_PER_STREAM,
): ExternalSlotClaim {
  const ids: string[] = [];
  const overflow = new Set<string>();
  for (const id of candidates) {
    if (taken.has(id) || overflow.has(id)) continue;
    if (taken.size >= max) {
      overflow.add(id);
      continue;
    }
    taken.add(id);
    ids.push(id);
  }
  return { ids, dropped: overflow.size };
}

interface FetchOptions {
  /** Explicit native permanent-live demand; never falls back to PostgreSQL. */
  liveQueue?: NativeExternalLiveQueue;
  /** Forwarded to the platform API call. */
  signal?: AbortSignal;
  /**
   * Treat a non-expired `ended` row as stale and re-resolve. Set by the
   * live-host refresh sweep (`refresh-external-streams.ts`): while a host
   * that chips this talent is still broadcasting, "their last stream ended"
   * is exactly the state a late-starting partner sits in, and the row must
   * not pin the chip to yesterday's VOD. Off by default so the one-shot
   * classify-time call keeps its historical cost.
   */
  refreshEnded?: boolean;
  /** The bounded live-host sweep may recheck a future waiting room for a new live POV. */
  refreshScheduled?: boolean;
}

interface FetchResult {
  status:
    | 'skipped_not_approved'
    | 'skipped_unsupported_platform'
    | 'skipped_no_channel_id'
    | 'skipped_already_fresh'
    | 'queued_live_refresh'
    | 'skipped_no_recent_stream'
    | 'skipped_quota'
    | 'created'
    | 'updated'
    | 'error';
  externalStreamId?: string;
  platformVideoId?: string;
  error?: string;
  /** Set with 'skipped_quota': the YouTube throttle mode that blocked the call. */
  quotaMode?: ThrottleMode;
}

/**
 * YouTube-only quota gate. 'normal' is the only mode in which this path may
 * spend: 'live-only' means the poll loop is already rationing discovery, and
 * 'stop' means nothing may call YouTube until the Pacific-day rollover.
 * Returns the blocking throttle mode, or null when the call may proceed
 * (always null for Twitch — Helix has its own limiter and no daily quota).
 */
async function youtubeQuotaBlock(platform: SupportedPlatform): Promise<ThrottleMode | null> {
  if (platform !== 'youtube') return null;
  const quota = await getQuotaSnapshot();
  return quota.mode === 'normal' ? null : quota.mode;
}

/**
 * One platform account of an external identity. `slot` names the column
 * group it came from so a resolved channel id or a repaired Twitch login is
 * written back to the right columns.
 */
interface PlatformSlot {
  slot: 'primary' | 'secondary';
  platform: SupportedPlatform;
  handle: string | null;
  channelId: string | null;
}

/** A snapshot stream tagged with the slot (and so the platform) that reported it. */
type SlotStream = PlatformStream & { platform: SupportedPlatform; slot: PlatformSlot['slot'] };

// A type alias, not an interface: the driver's row cast needs an implicit
// index signature, which interfaces do not get.
type ExternalStreamerSlotsRow = {
  platform: string | null;
  platform_handle: string | null;
  platform_channel_id: string | null;
  secondary_platform: string | null;
  secondary_handle: string | null;
  secondary_channel_id: string | null;
};

/** Twitch before YouTube: the free call goes first and may spare the metered one. */
const PLATFORM_CHECK_ORDER: Record<SupportedPlatform, number> = { twitch: 0, youtube: 1 };

/**
 * The identity's checkable platform slots, Twitch first regardless of which
 * slot is primary. A slot needs a supported platform and a handle or a
 * channel id; a secondary slot naming the primary's platform is ignored (the
 * DB CHECK forbids it, but a row could predate the constraint).
 */
export function orderPlatformSlots(ext: ExternalStreamerSlotsRow): PlatformSlot[] {
  const slots: PlatformSlot[] = [];
  const push = (
    slot: PlatformSlot['slot'],
    platform: string | null,
    handle: string | null,
    channelId: string | null,
  ): void => {
    if (!platform || !SUPPORTED_PLATFORMS.has(platform)) return;
    if (!handle && !channelId) return;
    slots.push({ slot, platform: platform as SupportedPlatform, handle, channelId });
  };
  push('primary', ext.platform, ext.platform_handle, ext.platform_channel_id);
  if (ext.secondary_platform !== ext.platform) {
    push('secondary', ext.secondary_platform, ext.secondary_handle, ext.secondary_channel_id);
  }
  return slots.sort((a, b) => PLATFORM_CHECK_ORDER[a.platform] - PLATFORM_CHECK_ORDER[b.platform]);
}

function slotChannelIdColumn(slot: PlatformSlot) {
  return sql.raw(slot.slot === 'primary' ? 'platform_channel_id' : 'secondary_channel_id');
}

function slotHandleColumn(slot: PlatformSlot) {
  return sql.raw(slot.slot === 'primary' ? 'platform_handle' : 'secondary_handle');
}

/**
 * Fetch the external streamer's current/upcoming/most-recent stream and
 * upsert an external_stream row. Safe to call multiple times — re-runs
 * short-circuit when a non-expired row already exists.
 *
 * Both platform slots of the identity are checked, Twitch first; the walk
 * stops at the first slot with a live broadcast (see {@link orderPlatformSlots}).
 *
 * Returns a status discriminator describing what happened; the caller
 * (classifier hook, refresh sweep, backfill CLI) decides how to report.
 */
export async function fetchAndUpsertExternalStream(
  externalStreamerId: string,
  detectedViaStreamId: string | null,
  options: FetchOptions = {},
): Promise<FetchResult> {
  if (externalLiveEnabled()) {
    await requestExternalLive(options.liveQueue ?? db(),externalStreamerId);
    return { status:'queued_live_refresh' };
  }
  if (options.liveQueue) throw new Error('Native external live requires permanent live destinations');
  const dbi = db();
  // Load the external_streamer row — both slots.
  const rows = (await dbi.execute(sql`
    SELECT id, platform, platform_handle, platform_channel_id, channel_url, review_status, display_name,
           secondary_platform, secondary_handle, secondary_channel_id
    FROM external_streamer
    WHERE id = ${externalStreamerId}::uuid
    LIMIT 1
  `)) as Array<
    ExternalStreamerSlotsRow & {
      id: string;
      channel_url: string | null;
      review_status: 'pending' | 'approved' | 'rejected';
      display_name: string | null;
    }
  >;
  const ext = rows[0];
  if (!ext) return { status: 'error', error: 'external_streamer not found' };
  if (ext.review_status !== 'approved') return { status: 'skipped_not_approved' };
  if (!ext.platform || !SUPPORTED_PLATFORMS.has(ext.platform)) {
    return { status: 'skipped_unsupported_platform' };
  }
  const slots = orderPlatformSlots(ext);
  if (slots.length === 0) return { status: 'skipped_no_channel_id' };

  // Idempotency: skip when a non-expired stream for this streamer
  // already exists AND the cached status is plausibly still current.
  //
  // Staleness heuristic — we re-resolve (one fetchChannelSnapshot = 3 quota
  // units) when:
  //   • status='scheduled' and scheduled_start_at has already passed —
  //     the talent should have flipped to 'live' by now; without this the
  //     row stays 'scheduled' forever until expires_at.
  //   • status='live' and last_polled_at is older than LIVE_REFRESH_MAX_AGE_MS
  //     (10 minutes) — they may have ended; flip to 'ended' so the watch
  //     page knows to show VOD chrome.
  //   • status='ended' and the caller passed `refreshEnded` — the live-host
  //     refresh sweep asking whether the talent has started a NEW broadcast
  //     since. Without it an `ended` row counts as fresh until expires_at
  //     (24h past the VOD), so a partner who goes live ten minutes after the
  //     host was classified is never picked up.
  // A future waiting room is not evidence that no other broadcast is live.
  // The live-host sweep may recheck it after its existing 20-minute interval.
  // The classify-time call still caps to one snapshot per detection; the
  // sweep bounds its own spend with a per-talent cooldown.
  const LIVE_REFRESH_MAX_AGE_MS = 10 * 60 * 1000;
  const fresh = (await dbi.execute(sql`
    SELECT id, platform_video_id, status, scheduled_start_at, last_polled_at
    FROM external_stream
    WHERE external_streamer_id = ${externalStreamerId}::uuid
      AND expires_at > now()
    ORDER BY ${externalStreamOrderSql('external_stream')}
    LIMIT 1
  `)) as Array<{
    id: string;
    platform_video_id: string;
    status: 'scheduled' | 'live' | 'ended' | string;
    scheduled_start_at: string | Date | null;
    last_polled_at: string | Date | null;
  }>;
  const freshRow = fresh[0];
  if (freshRow) {
    const now = Date.now();
    const scheduledMs = freshRow.scheduled_start_at
      ? new Date(freshRow.scheduled_start_at).getTime()
      : null;
    const lastPolledMs = freshRow.last_polled_at
      ? new Date(freshRow.last_polled_at).getTime()
      : null;
    const scheduledPastStart =
      freshRow.status === 'scheduled' && scheduledMs !== null && scheduledMs < now;
    const liveStale =
      freshRow.status === 'live' &&
      (lastPolledMs === null || now - lastPolledMs > LIVE_REFRESH_MAX_AGE_MS);
    const endedStale = freshRow.status === 'ended' && options.refreshEnded === true;
    const scheduledStale = freshRow.status === 'scheduled' && options.refreshScheduled === true &&
      (lastPolledMs === null || now - lastPolledMs >= 20 * 60 * 1000);
    if (!scheduledPastStart && !liveStale && !endedStale && !scheduledStale) {
      return {
        status: 'skipped_already_fresh',
        externalStreamId: freshRow.id,
        platformVideoId: freshRow.platform_video_id,
      };
    }
  }

  // Slot walk. Each slot costs one snapshot (~3 YouTube units / ~3-4 Helix
  // points) plus one resolve when its channel id is still unknown. Twitch is
  // checked first; a live Twitch broadcast ends the walk so the YouTube call
  // is never made for it. Failures are per slot — a 403 from one platform
  // must not hide the talent's broadcast on the other.
  const collected: SlotStream[] = [];
  let snapshots = 0;
  let quotaBlocked: ThrottleMode | null = null;
  let lastError: string | null = null;

  for (const slot of slots) {
    const adapter = slot.platform === 'youtube' ? youtubeAdapter : twitchAdapter;

    // Resolve handle → channel id when we don't have the channel id yet.
    //   - YouTube: 1 quota unit (channels.list). Handle form is "@kkb_yumi".
    //   - Twitch:  1 Helix point (users?login=…). Login form is "kkb_yumi"
    //              (no @ prefix; Twitch logins never carry one).
    // The result is persisted back to the slot's own column so subsequent
    // calls hit the fast path.
    let channelId = slot.channelId;
    if (!channelId) {
      const blocked = await youtubeQuotaBlock(slot.platform);
      if (blocked) {
        quotaBlocked = blocked;
        continue;
      }
      try {
        // Strip a leading "@" so admins who paste handles with the prefix
        // (`@kkb_yumi`) don't end up resolving `@@kkb_yumi`, which fails
        // on YouTube and is structurally wrong for Twitch.
        const handleNoAt = (slot.handle ?? '').replace(/^@/, '');
        const input = slot.platform === 'youtube' ? `@${handleNoAt}` : handleNoAt;
        const resolved = await adapter.resolveChannel(input);
        channelId = resolved.platformChannelId;
        // Raw SQL: the partial-unique index on lower(<slot>_channel_id) can
        // collide with a row that already carries this id (a handle and an
        // id extracted independently), and the ORM can't name the predicate.
        const idColumn = slotChannelIdColumn(slot);
        await dbi.execute(sql`
          UPDATE external_streamer
          SET ${idColumn} = ${channelId},
              updated_at = now()
          WHERE id = ${externalStreamerId}::uuid
            AND ${idColumn} IS NULL
        `);
      } catch (err) {
        log.warn('external-stream-fetch: resolve handle failed', {
          externalStreamerId,
          platform: slot.platform,
          slot: slot.slot,
          handle: slot.handle,
          error: String(err),
        });
        lastError = `resolve: ${String(err)}`;
        continue;
      }
    }

    // Gated AFTER the freshness short-circuit above: serving an existing row
    // costs nothing and must keep working while YouTube is throttled.
    const blocked = await youtubeQuotaBlock(slot.platform);
    if (blocked) {
      quotaBlocked = blocked;
      continue;
    }

    let snap;
    try {
      snap = await adapter.fetchChannelSnapshot(channelId, { lastPolledAt: null }, options);
    } catch (err) {
      if (err instanceof PlatformError && err.code === 'not_found') {
        snapshots += 1;
        continue;
      }
      log.warn('external-stream-fetch: snapshot failed', {
        externalStreamerId,
        platform: slot.platform,
        slot: slot.slot,
        channelId,
        error: String(err),
      });
      lastError = `snapshot: ${String(err)}`;
      continue;
    }
    snapshots += 1;

    // Backfill avatar_url from the fresh channel snapshot. The chip strip on
    // the watch page uses external_streamer.avatar_url to render an icon next
    // to each "feat. X" entry (apps/web/app/watch/[platform]/[videoId]/_collaborators.tsx);
    // when it's NULL the chip falls back to an initial-glyph avatar.
    //
    // Gated on `avatar_url IS NULL` so an admin-supplied override always
    // wins — admins occasionally pin a hand-picked PFP for talents whose
    // YouTube banner doesn't match their VTuber persona (e.g. talent
    // archive accounts). Once we have a value we leave it alone; an admin
    // can clear it to trigger a re-pull on the next refresh.
    //
    // Reuse this metadata update to repair the verified Twitch login used by
    // live playback — written to THIS slot's handle column, so a Twitch
    // secondary never overwrites a YouTube primary handle. The predicate
    // avoids writes when both fields are current.
    const twitchLogin = slot.platform === 'twitch' ? snap.channel.handle ?? null : null;
    if (snap.channel.avatarUrl || twitchLogin) {
      const handleColumn = slotHandleColumn(slot);
      await dbi.execute(sql`
        UPDATE external_streamer
        SET avatar_url = COALESCE(avatar_url, ${snap.channel.avatarUrl}),
            ${handleColumn} = COALESCE(${twitchLogin}, ${handleColumn}),
            updated_at = now()
        WHERE id = ${externalStreamerId}::uuid
          AND ((avatar_url IS NULL AND ${snap.channel.avatarUrl}::text IS NOT NULL)
            OR (${twitchLogin}::text IS NOT NULL
              AND ${handleColumn} IS DISTINCT FROM ${twitchLogin}))
      `);
    }

    await reconcileOrphanLiveRows(dbi, externalStreamerId, slot.platform, snap.streams);

    for (const stream of snap.streams) {
      collected.push({ ...stream, platform: slot.platform, slot: slot.slot });
    }
    // A live broadcast here is the collab POV; the other slot is not worth a
    // metered call (the talent is not simulcasting for our purposes).
    if (snap.streams.some((stream) => stream.status === 'live')) break;
  }

  const pick = pickRelevantStream(collected);
  if (!pick) {
    // Report the reason that changes the caller's behaviour: a YouTube slot
    // the quota gate kept us from checking makes this inconclusive (the
    // backfill CLI stops its walk on it); a slot that only errored is an
    // error; otherwise the talent genuinely has nothing recent.
    if (quotaBlocked) return { status: 'skipped_quota', quotaMode: quotaBlocked };
    if (snapshots === 0 && lastError) return { status: 'error', error: lastError };
    return { status: 'skipped_no_recent_stream' };
  }

  const expiresAt = computeExpiresAt(pick);

  // postgres-js doesn't reliably bind Date objects through tagged-template
  // params in this code path — it tries to call Buffer.byteLength() on the
  // Date and crashes ("must be of type string"). Convert to ISO strings +
  // explicit timestamptz casts so the driver sees text it knows how to bind.
  const scheduledIso = pick.scheduledStartAt?.toISOString() ?? null;
  const startIso = pick.actualStartAt?.toISOString() ?? null;
  const endIso = pick.actualEndAt?.toISOString() ?? null;
  const upserted = (await dbi.execute(sql`
    INSERT INTO external_stream (
      external_streamer_id, platform, platform_video_id, title, description,
      thumbnail_url, status, scheduled_start_at, actual_start_at, actual_end_at,
      detected_via_stream_id, expires_at, last_polled_at
    )
    VALUES (
      ${externalStreamerId}::uuid,
      ${pick.platform},
      ${pick.platformVideoId},
      ${pick.title},
      ${pick.description},
      ${pick.thumbnailUrl},
      ${pick.status}::stream_status,
      ${scheduledIso}::timestamptz,
      ${startIso}::timestamptz,
      ${endIso}::timestamptz,
      ${detectedViaStreamId ? sql`${detectedViaStreamId}::uuid` : sql`NULL`},
      ${expiresAt.toISOString()}::timestamptz,
      now()
    )
    ON CONFLICT (platform, platform_video_id) DO UPDATE SET
      title             = EXCLUDED.title,
      description       = EXCLUDED.description,
      thumbnail_url     = EXCLUDED.thumbnail_url,
      status            = EXCLUDED.status,
      scheduled_start_at = COALESCE(EXCLUDED.scheduled_start_at, external_stream.scheduled_start_at),
      actual_start_at   = COALESCE(EXCLUDED.actual_start_at,   external_stream.actual_start_at),
      actual_end_at     = COALESCE(EXCLUDED.actual_end_at,     external_stream.actual_end_at),
      detected_via_stream_id = COALESCE(external_stream.detected_via_stream_id, EXCLUDED.detected_via_stream_id),
      expires_at        = EXCLUDED.expires_at,
      last_polled_at    = now(),
      updated_at        = now()
    RETURNING id, (xmax = 0) AS created
  `)) as Array<{ id: string; created: boolean }>;
  const row = upserted[0];
  if (!row) return { status: 'error', error: 'upsert returned no row' };

  log.info('external-stream-fetch: upserted', {
    externalStreamerId,
    platform: pick.platform,
    slot: pick.slot,
    displayName: ext.display_name,
    platformVideoId: pick.platformVideoId,
    status: pick.status,
    expiresAt: expiresAt.toISOString(),
  });

  return {
    status: row.created ? 'created' : 'updated',
    externalStreamId: row.id,
    platformVideoId: pick.platformVideoId,
  };
}

/**
 * Two snapshot streams describe the same broadcast when their start anchors
 * sit within this window. Retained for legacy non-Twitch orphan cleanup;
 * Twitch rows without an archive in the bounded snapshot are expired.
 */
const SAME_BROADCAST_START_TOLERANCE_MS = 60_000;

/**
 * Flip this streamer's `live` rows that the fresh snapshot no longer reports
 * as live to `ended` — the external_stream twin of the orphan reconciliation
 * `applyChannelSnapshot` runs for roster streams (packages/db/src/ingest.ts).
 *
 * Why it's needed: Twitch's helix/streams drops a broadcast the moment it
 * ends, with no end-time on the way out, so a `live` row only ever flips if
 * something re-polls THAT row. The upsert above is keyed on
 * (platform, platform_video_id), and a freshly started Twitch broadcast is
 * keyed by its ephemeral stream-id until the archive appears — after which
 * the adapter reports the persistent VOD-id instead. The next snapshot then
 * inserts a second row under the VOD-id and the stream-id row is never
 * touched again: it sits at status='live' for its full 36h expiry, and the
 * moment the talent goes live again the streamer has TWO unexpired live rows.
 * The multi-view panel mounted both (SHAKA on Y7Grw0cJXms, 2026-09-02).
 *
 * The snapshot is authoritative: the caller only reaches here on a
 * successful adapter response, so "not in the live set" means "not live".
 *
 * An orphan whose start anchor coincides with a snapshot stream is the same
 * broadcast under its throwaway id — a pure duplicate with no watchable
 * embed, so it is expired outright rather than left as a dead-link `ended`
 * row the chip strip could still pick. A Twitch orphan is also expired if
 * its id is absent from the snapshot's playable archives (including no-VOD
 * broadcasts). A failed snapshot never reaches reconciliation. Archives
 * outside the bounded latest-five window conservatively lose their temp link.
 * Non-Twitch orphans otherwise keep their expiry, like roster orphans.
 */
async function reconcileOrphanLiveRows(
  dbi: ReturnType<typeof db>,
  externalStreamerId: string,
  platform: SupportedPlatform,
  streams: PlatformStream[],
): Promise<void> {
  const orphans = (await dbi.execute(sql`
    SELECT id, platform_video_id, actual_start_at
    FROM external_stream
    WHERE external_streamer_id = ${externalStreamerId}::uuid
      AND platform = ${platform}
      AND status = 'live'
  `)) as Array<{
    id: string;
    platform_video_id: string;
    actual_start_at: string | Date | null;
  }>;
  if (orphans.length === 0) return;

  const liveIds = new Set(streams.filter((s) => s.status === 'live').map((s) => s.platformVideoId));
  const startAnchors = streams
    .map((s) => s.actualStartAt?.getTime())
    .filter((t): t is number => typeof t === 'number');

  for (const orphan of orphans) {
    if (liveIds.has(orphan.platform_video_id)) continue;
    const startMs = orphan.actual_start_at ? new Date(orphan.actual_start_at).getTime() : null;
    const missingTwitchArchive = platform === 'twitch' && !streams.some(
      (stream) => stream.platformVideoId === orphan.platform_video_id && stream.hasArchive,
    );
    const duplicate =
      platform !== 'twitch' && startMs !== null &&
      startAnchors.some((t) => Math.abs(t - startMs) < SAME_BROADCAST_START_TOLERANCE_MS);
    await dbi.execute(sql`
      UPDATE external_stream
      SET status         = 'ended',
          actual_end_at  = COALESCE(actual_end_at, now()),
          expires_at     = ${duplicate || missingTwitchArchive ? sql`LEAST(expires_at, now())` : sql`expires_at`},
          last_polled_at = now(),
          updated_at     = now()
      WHERE id = ${orphan.id}::uuid
    `);
    log.info('external-stream-fetch: reconciled orphan live row', {
      externalStreamerId,
      platform,
      externalStreamId: orphan.id,
      platformVideoId: orphan.platform_video_id,
      duplicateOfSnapshotStream: duplicate,
      missingTwitchArchive,
    });
  }
}

/**
 * Pick the single video to materialise as the talent's "current" stream.
 *   1. Currently LIVE — that's the collab POV the host page would link to.
 *   2. Most imminent SCHEDULED — useful for "starting soon" cases.
 *   3. Most recent ENDED within 24h — collab VOD viewers may still want.
 *   4. Otherwise null — talent has nothing relevant; skip the page.
 */
function pickRelevantStream<T extends PlatformStream>(streams: T[]): T | null {
  if (streams.length === 0) return null;
  const live = streams.filter((s) => s.status === 'live');
  if (live.length > 0) {
    // Latest actual_start_at — rare to have two live broadcasts on one
    // channel, but if it happens pick the freshest.
    live.sort((a, b) =>
      (b.actualStartAt?.getTime() ?? 0) - (a.actualStartAt?.getTime() ?? 0),
    );
    return live[0] ?? null;
  }
  const scheduled = streams
    .filter((s) => s.status === 'scheduled' && s.scheduledStartAt)
    .sort((a, b) =>
      (a.scheduledStartAt?.getTime() ?? Infinity) -
      (b.scheduledStartAt?.getTime() ?? Infinity),
    );
  if (scheduled.length > 0) return scheduled[0] ?? null;
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const recentEnded = streams
    .filter((s) => s.status === 'ended' && (s.actualEndAt?.getTime() ?? 0) >= cutoff)
    .sort((a, b) =>
      (b.actualEndAt?.getTime() ?? 0) - (a.actualEndAt?.getTime() ?? 0),
    );
  return recentEnded[0] ?? null;
}

/**
 * 24h from actual_end_at (a real "post-stream grace" period), or 36h from
 * the start anchor when end isn't known yet — long streams shouldn't lose
 * their page mid-broadcast.
 */
function computeExpiresAt(s: PlatformStream): Date {
  if (s.actualEndAt) return new Date(s.actualEndAt.getTime() + 24 * 3600 * 1000);
  if (s.actualStartAt) return new Date(s.actualStartAt.getTime() + 36 * 3600 * 1000);
  if (s.scheduledStartAt) return new Date(s.scheduledStartAt.getTime() + 36 * 3600 * 1000);
  return new Date(Date.now() + 36 * 3600 * 1000);
}
