/**
 * Shared ingestion logic — applied identically by the worker poll loop and
 * by the WebSub callback handler. Keep this stateless and side-effect-free
 * apart from the DB writes it explicitly performs.
 *
 * SnapshotStream is a type-only alias of PlatformStream so the persisted
 * shape cannot silently drift from the adapters. `import type` keeps the
 * YouTube/Twitch runtimes out of this module.
 */
import { createHash } from 'node:crypto';
import { eq, and, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { PlatformStream } from '@tsukimi/platform';
import { isTwitchSchedulePlaceholder } from '@tsukimi/platform';
import {
  channel,
  channelPlatformLink,
  HIDDEN_REASON_YOUTUBE_NOSHOW,
  notificationOutbox,
  stream,
  streamStatusHistory,
  streamViewerSnapshot,
} from './schema';
import type { NotificationKind, Platform, StreamStatus } from './schema';
import { usablePlatformAvatarUrl } from './avatar';
import { classifyTopic } from './topic';
import { readYouTubeSnapshotState, mergeYouTubeLifecycle } from './youtube-lifecycle';
import type { SQL } from 'drizzle-orm';

export interface SnapshotChannelMeta {
  displayName?: string;
  avatarUrl?: string | null;
  bannerUrl?: string | null;
  description?: string | null;
}

export type SnapshotStream = PlatformStream;

/**
 * Query-builder surface `applyChannelSnapshot` / `findChannelByPlatformId`
 * actually touch. Structural so the production Drizzle client, a transaction,
 * and the no-DB fake in ingest.test.ts all type-check against it — not the
 * full `PostgresJsDatabase`, which the fake cannot satisfy.
 *
 * Result rows stay `any` on purpose: callers annotate the awaited shape, and
 * the fake cannot reproduce Drizzle's SelectedFields inference.
 */
export interface SnapshotDb {
  execute?(query: SQL): Promise<any[]>;
  transaction?<T>(callback: (tx: SnapshotDb) => Promise<T>): Promise<T>;
  insert(table: unknown): {
    values(rows: unknown): SnapshotInsertValues;
  };
  update(table: unknown): {
    set(values: unknown): {
      where(condition: unknown): PromiseLike<unknown>;
    };
  };
  select(fields?: unknown): {
    from(table: unknown): {
      where(condition: unknown): SnapshotSelectWhere;
    };
  };
}

interface SnapshotInsertValues extends PromiseLike<unknown> {
  onConflictDoNothing(): PromiseLike<unknown>;
  onConflictDoUpdate(config: {
    target: unknown;
    set: Record<string, unknown>;
    setWhere?: unknown;
  }): {
    returning(selection?: unknown): PromiseLike<any[]>;
  };
}

interface SnapshotSelectWhere extends PromiseLike<any[]> {
  limit(n: number): PromiseLike<any[]>;
}

export interface ApplySnapshotResult {
  liveCount: number;
  scheduledCount: number;
  /**
   * Subset of `scheduledCount`: streams whose `scheduledStartAt` is within
   * `IMMINENT_LEAD_MS` ahead OR up to `LATE_GIVE_UP_MS` past. Used to bump
   * the channel into the "live" poll tier so the scheduled→live transition
   * is detected within ~30s and the homepage's Live rail can show a
   * countdown / "waiting for streamer" card without a multi-minute gap.
   */
  imminentScheduledCount: number;
  inserted: number;
  /**
   * Snapshot entries that already had a stream row, plus orphaned live rows
   * force-ended below. Counts rows the snapshot *matched*, not rows the
   * upsert physically wrote — the upsert's setWhere skips rows whose columns
   * are all unchanged. Callers use this as "the poll covered live rows":
   * with a live stream anywhere it is >0 on essentially every tick, so it
   * must never gate an unfloored cache revalidation — that is what
   * `visibleChanges` is for.
   */
  updated: number;
  transitions: number;
  /**
   * Changes a viewer can SEE on the CDN-cached public pages: brand-new rows,
   * status transitions (orphan force-ends included), and edits to the
   * card-visible fields of existing rows — title, scheduled start, category.
   * Deliberately excludes viewer-count deltas and description/thumbnail/
   * archive churn: those refresh on the poll loop's floored cadence.
   *
   * Exists because gating revalidation on `updated` re-baked every tagged
   * ISR page variant on every tick a stream was live (~23k ISR writes/day
   * against a 200k/month quota). Callers push immediately when this is >0
   * and coalesce otherwise.
   */
  visibleChanges: number;
}

/**
 * Timestamp equality with null awareness, tolerant of drivers that return
 * timestamps as strings. `===` on Dates compares identity, never instants.
 */
export function sameInstant(
  a: Date | string | null | undefined,
  b: Date | string | null | undefined,
): boolean {
  const at = a == null ? null : new Date(a).getTime();
  const bt = b == null ? null : new Date(b).getTime();
  return at === bt;
}

const YOUTUBE_NOSHOW_STATUS_SUFFIX = `:${HIDDEN_REASON_YOUTUBE_NOSHOW}`;

/** Decode the quota-neutral status/provenance projection used by snapshot ingest. */
export function decodeStoredStatusMarker(marker: string): {
  status: StreamStatus;
  hiddenReason: string | null;
} {
  if (marker.endsWith(YOUTUBE_NOSHOW_STATUS_SUFFIX)) {
    return {
      status: marker.slice(0, -YOUTUBE_NOSHOW_STATUS_SUFFIX.length) as StreamStatus,
      hiddenReason: HIDDEN_REASON_YOUTUBE_NOSHOW,
    };
  }
  return { status: marker as StreamStatus, hiddenReason: null };
}

/** Whether this authoritative snapshot reverses a prior automatic hide. */
export function shouldUnhideFromSnapshot(
  previous: {
    status: StreamStatus;
    hiddenReason: string | null;
  },
  next: Pick<SnapshotStream, 'status' | 'scheduledStartAt' | 'actualStartAt' | 'hasArchive'>,
  nowMs = Date.now(),
): boolean {
  if (previous.hiddenReason !== HIDDEN_REASON_YOUTUBE_NOSHOW) return false;

  // SQL also rescues a legacy/manual hidden row on a transition into live.
  // The normal status comparison already tallies those for revalidation; this
  // helper covers the provenance-only paths where status may stay unchanged.
  if (next.status === 'live' && previous.status !== 'live') return true;

  if (next.status === 'scheduled') {
    return next.scheduledStartAt != null && next.scheduledStartAt.getTime() > nowMs;
  }

  // A worker outage can miss the entire live window. An archive plus an
  // authoritative actual start proves the broadcast occurred even when the
  // next observed state is scheduled → ended.
  return next.status === 'ended' && next.actualStartAt != null && next.hasArchive;
}

/** Begin tighter polling this far before a scheduled start. */
const IMMINENT_LEAD_MS = 5 * 60 * 1000;
/** Stop counting a no-show scheduled stream as imminent after this much overdue. */
const LATE_GIVE_UP_MS = 90 * 60 * 1000;

const JST_OFFSET_MINUTES = 9 * 60;

export function channelMediaRefreshCutoff(now = new Date()): Date {
  return dayStartAtFixedOffset(now, JST_OFFSET_MINUTES);
}

export function shouldRefreshChannelMedia(lastRefreshedAt: Date | null | undefined, now = new Date()): boolean {
  return !lastRefreshedAt || lastRefreshedAt < channelMediaRefreshCutoff(now);
}

/**
 * Idempotently apply a channel snapshot to the DB.
 * - Updates the channel's description if provided.
 * - Updates the channel's avatar/banner at most once per JST day.
 * - For each stream: inserts new ones, updates existing ones, records
 *   stream_status_history rows when status transitions.
 * - DOES NOT update channel_platform_link.last_polled_at — the caller owns
 *   that timestamp because some callers (WebSub) want to refresh it on
 *   every push while others (poll) do it via their tick state machine.
 */
/**
 * How far behind a stream's real start we still consider a "went live"
 * announcement worth sending.
 *
 * Measured detection lag against 692 transitions over 30 days: YouTube p90 is
 * 161s, Twitch p90 is 313s (Twitch is slower because helix has no push
 * equivalent to WebSub). 30 minutes therefore clears the worst honest case by
 * ~6x while still rejecting the two cases that would otherwise spam the
 * channel: `backfill-archives` re-walking historical broadcasts, and a
 * newly-added channel whose in-progress stream we are seeing for the first
 * time hours after it started.
 *
 * Note this is deliberately checked against the STREAM's start time, not the
 * outbox row's created_at — a backfill creates fresh rows for ancient streams,
 * so row age cannot tell the two apart. The drain applies its own age cap on
 * created_at for the separate "daemon was down" case.
 */
const NOTIFY_LIVE_MAX_AGE_MS = 30 * 60_000;

/**
 * Decide whether a status transition is worth announcing, and as what.
 *
 * Pure and exported so the freshness rules are testable without a database —
 * they are the whole of the spam protection, and a bad boundary here is only
 * visible in production as a Discord channel full of week-old streams.
 */
export function notificationKindForTransition(args: {
  fromStatus: StreamStatus | null;
  toStatus: StreamStatus;
  actualStartAt: Date | null;
  scheduledStartAt: Date | null;
  now: Date;
}): NotificationKind | null {
  const { fromStatus, toStatus, actualStartAt, scheduledStartAt, now } = args;

  if (toStatus === 'live') {
    // No start time means we cannot establish freshness, so we stay quiet.
    // In practice this never fires — 0 of 692 live transitions over 30 days
    // had a null actual_start_at, on either platform — but "announce it
    // anyway" would make the backfill path unbounded.
    if (!actualStartAt) return null;
    const ageMs = now.getTime() - actualStartAt.getTime();
    // A future actualStartAt (clock skew, or an upstream field we misread)
    // is not evidence of freshness either way; treat only the recent past as
    // announceable.
    if (ageMs < 0 || ageMs > NOTIFY_LIVE_MAX_AGE_MS) return null;
    return 'live';
  }

  if (toStatus === 'scheduled') {
    // Only a FIRST appearance. A live stream that reverts to scheduled (the
    // YouTube "stream ended, waiting room reopened" flap) is not a new slot,
    // and the unique index would swallow it anyway — this just keeps the
    // intent legible at the call site.
    if (fromStatus !== null) return null;
    if (!scheduledStartAt) return null;
    // Already-past slots are backfill or a stale row, never news.
    if (scheduledStartAt.getTime() <= now.getTime()) return null;
    return 'scheduled';
  }

  return null;
}

export type ApplySnapshotArgs = {
    channelId: string;
    platform: Platform;
    channelMeta?: SnapshotChannelMeta;
    streams: SnapshotStream[];
    /**
     * Skip the "any DB row that says `live` but is missing from the snapshot
     * gets ended" reconciliation step. Set this when applying a partial
     * snapshot — e.g. an archive backfill that only contains historical
     * `ended` videos — so a currently-live broadcast isn't accidentally
     * marked ended just because the archive query didn't list it.
     */
    skipOrphanReconciliation?: boolean;
  };

export async function applyChannelSnapshot(dbi: SnapshotDb, args: ApplySnapshotArgs): Promise<ApplySnapshotResult> {
  // Drizzle roots and savepoints both implement transaction. The builder-only
  // test double exercises the unchanged Twitch/legacy SQL contract.
  if (args.platform === 'youtube' && dbi.execute) {
    if (!dbi.transaction) throw new Error('YouTube ingestion requires a transaction');
    return dbi.transaction(tx => applySnapshotLocked(tx, args));
  }
  return applySnapshotLocked(dbi, args);
}

async function applySnapshotLocked(
  dbi: SnapshotDb,
  args: ApplySnapshotArgs,
): Promise<ApplySnapshotResult> {
  const titleObservedAt = new Date(); // Snapshot receipt, before any DB wait.
  // Twitch helix/schedule placeholders are excluded site-wide — drop any that
  // still arrive from an older adapter build so they cannot be re-upserted.
  let streams: (SnapshotStream & { youtubeEvidence?: number })[] =
    args.platform === 'twitch'
      ? args.streams.filter(
          (ps) => !(ps.status === 'scheduled' && isTwitchSchedulePlaceholder(ps.platformVideoId)),
        )
      : args.streams;

  const compact = args.platform === 'youtube' && dbi.execute
    ? await readYouTubeSnapshotState({ execute: dbi.execute.bind(dbi) }, streams, args.channelId) : null;
  const evidenceActive = compact?.active ?? false;
  const compactById = new Map(compact?.rows.map(row => [row.platformVideoId, row]));
  // Normalize once, under the shared transaction locks, BEFORE counters,
  // visibility, history, notifications and SQL SET/setWhere consume the state.
  // Strict lifecycle evidence remains monotonic, even with measured viewers.
  const rejectedLiveIds = new Set<string>();
  streams = streams.map(ps => {
    const previous = compactById.get(ps.platformVideoId);
    if (evidenceActive) return mergeYouTubeLifecycle(ps, previous);
    if (!previous?.rejectedLive) return ps;
    rejectedLiveIds.add(ps.platformVideoId);
    const [end, viewers] = previous.rejectedLive;
    return { ...ps, status: 'ended', actualEndAt: new Date(end), concurrentViewers: viewers };
  });

  const result: ApplySnapshotResult = {
    liveCount: 0,
    scheduledCount: 0,
    imminentScheduledCount: 0,
    inserted: 0,
    updated: 0,
    transitions: 0,
    visibleChanges: 0,
  };

  // Channel-level metadata refresh. Description can move with every platform
  // snapshot; avatar/banner are gated to one write per JST day so frequent
  // stream polls do not churn profile media.
  //
  // The IS DISTINCT FROM guard is the same treatment the stream upsert's
  // setWhere got: without it this fired a real tuple write (dead tuple + WAL
  // + updated_at bump on a TOASTed column) every poll tick per channel —
  // measured at one write per ~5.6s in production — for a value that almost
  // never changes.
  const metadataNow = new Date();
  if (args.channelMeta?.description) {
    await dbi
      .update(channel)
      .set({
        description: args.channelMeta.description,
        updatedAt: metadataNow,
      })
      .where(
        and(
          eq(channel.id, args.channelId),
          eq(channel.primaryPlatform, args.platform),
          sql`${channel.description} IS DISTINCT FROM ${args.channelMeta.description}`,
        ),
      );
  }

  // Do not let upstream default profile art overwrite curated member art.
  const nextAvatarUrl = usablePlatformAvatarUrl(args.channelMeta?.avatarUrl);
  if (nextAvatarUrl || args.channelMeta?.bannerUrl) {
    await dbi
      .update(channel)
      .set({
        ...(nextAvatarUrl ? { avatarUrl: nextAvatarUrl } : {}),
        ...(args.channelMeta?.bannerUrl ? { bannerUrl: args.channelMeta.bannerUrl } : {}),
        mediaRefreshedAt: metadataNow,
        updatedAt: metadataNow,
      })
      .where(
        and(
          eq(channel.id, args.channelId),
          or(
            isNull(channel.mediaRefreshedAt),
            lt(channel.mediaRefreshedAt, channelMediaRefreshCutoff(metadataNow)),
          ),
        ),
      );
  }

  // Tally counters from the snapshot in one pass — no DB calls needed.
  const tallyNowMs = Date.now();
  for (const ps of streams) {
    if (ps.status === 'live') result.liveCount += 1;
    if (ps.status === 'scheduled') {
      result.scheduledCount += 1;
      if (ps.scheduledStartAt) {
        const deltaMs = ps.scheduledStartAt.getTime() - tallyNowMs;
        if (deltaMs <= IMMINENT_LEAD_MS && deltaMs >= -LATE_GIVE_UP_MS) {
          result.imminentScheduledCount += 1;
        }
      }
    }
  }

  if (streams.length > 0) {
    // Pre-fetch existing rows in a single query so we can compute
    // inserted/updated/transitions counters without N round-trips.
    const platformVideoIds = streams.map((ps) => ps.platformVideoId);
    const existingRowsRaw: {
      id: string;
      platformVideoId: string;
      statusMarker: string;
      title?: string | null;
      scheduledStartAt?: Date | null;
      gameNameRaw?: string | null;
      visibleDiff?: boolean;
      isHidden?: boolean;
      hiddenReason?: string | null;
    }[] = compact ? compact.rows.map(row => ({ ...row, statusMarker: row.status })) : await dbi
      .select({
        id: stream.id,
        platformVideoId: stream.platformVideoId,
        // Preserve the existing status field's wire shape for ordinary rows;
        // only the rare automatic no-show carries a suffix. Selecting a new
        // provenance column on every 5-second poll would add recurring
        // Supabase egress even though almost every value is NULL.
        statusMarker: sql<string>`case
          when ${stream.hiddenReason} = ${sql.raw(`'${HIDDEN_REASON_YOUTUBE_NOSHOW}'`)}
            then ${stream.status}::text || ${sql.raw(`'${YOUTUBE_NOSHOW_STATUS_SUFFIX}'`)}
          else ${stream.status}::text
        end`,
        // The card-visible fields, for the visibleChanges tally below.
        title: stream.title,
        scheduledStartAt: stream.scheduledStartAt,
        gameNameRaw: stream.gameNameRaw,
      })
      .from(stream)
      .where(
        and(
          eq(stream.platform, args.platform),
          inArray(stream.platformVideoId, platformVideoIds),
        ),
      );

    const existingRows = existingRowsRaw.map(({ statusMarker, ...row }) => ({
      ...row,
      ...decodeStoredStatusMarker(statusMarker),
      ...(row.hiddenReason !== undefined ? { hiddenReason: row.hiddenReason } : {}),
    }));

    const existingByVideoId = new Map<string, (typeof existingRows)[number]>();
    for (const row of existingRows) {
      existingByVideoId.set(row.platformVideoId, row);
    }

    // Tally inserted vs. updated up front based on the pre-fetch, and count
    // the changes a viewer could actually see on a cached page. Status moves
    // are compared here too (not via `transitions`) so the tally lives in one
    // place; gameNameRaw mirrors the upsert's COALESCE — an incoming null
    // preserves the stored category and is not a change.
    for (const ps of streams) {
      const prev = existingByVideoId.get(ps.platformVideoId);
      if (!prev) {
        result.inserted += 1;
        result.visibleChanges += 1;
        continue;
      }
      result.updated += 1;
      if (
        prev.status !== ps.status ||
        (prev.visibleDiff ?? ((prev.title ?? null) !== (ps.title ?? null) ||
          !sameInstant(prev.scheduledStartAt, ps.scheduledStartAt) ||
          (ps.gameNameRaw != null && prev.gameNameRaw !== ps.gameNameRaw))) ||
        (!rejectedLiveIds.has(ps.platformVideoId) && shouldUnhideFromSnapshot(prev, ps, tallyNowMs))
      ) {
        result.visibleChanges += 1;
      }
    }

    const now = new Date();
    const rowsToUpsert = streams.map((ps) => ({
      channelId: args.channelId,
      platform: args.platform,
      platformVideoId: ps.platformVideoId,
      title: ps.title,
      titleObservedAt,
      titleObservedHash: createHash('md5').update(ps.title).digest('hex'),
      description: ps.description,
      status: ps.status,
      ...(evidenceActive ? { youtubeEvidence: ps.youtubeEvidence } : {}),
      scheduledStartAt: ps.scheduledStartAt,
      actualStartAt: ps.actualStartAt,
      actualEndAt: ps.actualEndAt,
      thumbnailUrl: ps.thumbnailUrl,
      concurrentViewers: ps.concurrentViewers,
      isMembersOnly: ps.isMembersOnly,
      hasArchive: ps.hasArchive,
      gameNameRaw: ps.gameNameRaw,
      topicSlug: classifyTopic({
        title: ps.title,
        description: ps.description,
        gameNameRaw: ps.gameNameRaw,
      }),
    }));

    // Single bulk upsert keyed on the existing
    // (platform, platform_video_id) unique index. The SET clause matches
    // the previous UPDATE branch — note isMembersOnly is intentionally
    // omitted on update to mirror prior behavior (only set on insert).
    // topicSlug + gameNameRaw ARE refreshed on update because a Twitch
    // broadcast can switch categories mid-stream.
    //
    // `setWhere` suppresses the write when nothing the SET clause would
    // touch has actually changed — the SQL-level twin of the chat flush's
    // aggregateSig guard. The YouTube adapter re-reports the same ten most
    // recent videos on every poll (maxResults=10), so a channel whose
    // uploads have all ended used to burn ten dead tuples per tick, each
    // dragging a ~2KB TOASTed description through autovacuum purely to bump
    // updated_at. On the widest column of the largest table, against a
    // 500MB free-tier ceiling, that was the dominant source of bloat.
    //
    // INVARIANT: the predicate must name EVERY column in `set` except
    // updatedAt and the derived title-observation timestamp/hash. Those are
    // stamped only on an already-required write, never a reason to force one.
    // Miss a content column and a genuine change is silently dropped; include
    // updatedAt — which moves by definition on every poll — and the guard
    // never fires at all. Keep the two lists in the same order so a
    // reviewer can diff them by eye.
    // A live broadcast must never be invisible. `is_hidden` is otherwise a
    // one-way door: the ops toolkit's delete.mjs and reconcileStaleScheduled
    // both set it true for a dead or privated upstream, and nothing anywhere
    // sets it back to false — so a row hidden while it was still `scheduled`
    // stays hidden after it goes live. That happened on 2026-08-13:
    // youtube/rANWlvTQLOU was hidden 7 minutes before its slot on a genuine
    // "Private video" reading, went live 29 minutes later, and sat invisible
    // at ~3.9k concurrent viewers with no way back short of a manual UPDATE.
    // Clearing on the live transition is the same rule
    // refreshChannelPlaylists already applies when a hidden playlist
    // reappears upstream.
    //
    // Deliberately narrow: the TRANSITION into live clears any hidden row,
    // while future-reschedule and archived-broadcast evidence may clear only
    // an automatic youtube_no_show. The first version cleared on every live
    // tick (`excluded.status = 'live'` alone), which made a currently-live
    // stream impossible for a moderator to keep hidden: the next 30s poll
    // silently reverted it. The stored-status and provenance guards preserve
    // moderator hides. A row already in the desired state compares equal, so
    // these branches add no write churn.
    //
    // Shared between the SET clause and `setWhere` on purpose: the guard has
    // to compare against exactly what the SET writes, and one expression
    // makes that structurally true rather than a thing to remember.
    // An automatically hidden YouTube no-show also comes back when upstream
    // later reports a future reschedule, or when an actual start plus archive
    // proves we missed the complete live window. A NULL reason is a moderator
    // hide and never enters those two arms.
    // Internal enum literal, not user input. Keep it inline so the same SQL
    // fragment renders identically in SET and setWhere; separate bound copies
    // would receive different placeholder numbers and defeat the structural
    // equality regression test below this invariant.
    const youtubeNoshowReason = sql.raw(`'${HIDDEN_REASON_YOUTUBE_NOSHOW}'`);
    const legacyUpstreamProvesVisible = sql`(
      (excluded.status = 'live' and "stream"."status" is distinct from 'live')
      or (
        "stream"."hidden_reason" = ${youtubeNoshowReason}
        and (
          (
            excluded.status = 'scheduled'
            and excluded.scheduled_start_at is not null
            and excluded.scheduled_start_at > now()
          )
          or (
            excluded.status = 'ended'
            and excluded.actual_start_at is not null
            and excluded.has_archive = true
          )
        )
      )
    )`;
    // A rejected live payload must not masquerade as new archive evidence
    // merely because normalization restored the stored end timestamp.
    const allowVisibilityChange = rejectedLiveIds.size === 0 ? sql`true`
      : sql`excluded.platform_video_id NOT IN (${sql.join([...rejectedLiveIds].map(id => sql`${id}`), sql`, `)})`;
    // Keep the exact stored timestamptz (including PostgreSQL microseconds)
    // on rejection; Date round-tripping it would turn a no-op into a write.
    const retainStrictLifecycle = sql`excluded.youtube_evidence <= "stream"."youtube_evidence"`;
    const writtenActualStartAt = evidenceActive
      ? sql`case when ${retainStrictLifecycle} then "stream"."actual_start_at" else excluded.actual_start_at end`
      : sql`excluded.actual_start_at`;
    const writtenActualEndAt = evidenceActive
      ? sql`case when ${retainStrictLifecycle} then "stream"."actual_end_at" else excluded.actual_end_at end`
      : rejectedLiveIds.size === 0 ? sql`excluded.actual_end_at`
      : sql`case when ${allowVisibilityChange} then excluded.actual_end_at else "stream"."actual_end_at" end`;
    const upstreamProvesVisible = evidenceActive ? sql`(
      "stream"."hidden_reason" IN ('youtube_no_show','upstream_gone') AND (
        (excluded.youtube_evidence > 0 AND excluded.status = 'live')
        OR (excluded.youtube_evidence = 2 AND excluded.actual_start_at IS NOT NULL AND excluded.has_archive)
        OR ("stream"."hidden_reason" = 'youtube_no_show' AND excluded.status = 'scheduled'
          AND excluded.scheduled_start_at > now())
      )
    )` : sql`(${allowVisibilityChange} AND ${legacyUpstreamProvesVisible})`;
    const unhideWhenUpstreamProvesVisible = sql`case
      when ${upstreamProvesVisible} then false
      else "stream"."is_hidden"
    end`;
    const clearReasonWhenUpstreamProvesVisible = sql`case
      when ${upstreamProvesVisible} then null
      else "stream"."hidden_reason"
    end`;

    const upserted: { id: string; platformVideoId: string; status: StreamStatus }[] = await dbi
      .insert(stream)
      .values(rowsToUpsert)
      .onConflictDoUpdate({
        target: [stream.platform, stream.platformVideoId],
        set: {
          title: sql`excluded.title`,
          titleObservedAt: sql`excluded.title_observed_at`,
          titleObservedHash: sql`excluded.title_observed_hash`,
          description: sql`excluded.description`,
          status: sql`excluded.status`,
          ...(evidenceActive ? { youtubeEvidence: sql`excluded.youtube_evidence` } : {}),
          scheduledStartAt: sql`excluded.scheduled_start_at`,
          actualStartAt: writtenActualStartAt,
          actualEndAt: writtenActualEndAt,
          thumbnailUrl: sql`excluded.thumbnail_url`,
          concurrentViewers: sql`excluded.concurrent_viewers`,
          // Refresh on update too: a Twitch row first persisted with
          // hasArchive=false (VOD not yet visible) flips true on the next
          // poll once helix/videos returns the new archive entry.
          hasArchive: sql`excluded.has_archive`,
          // COALESCE, not a bare overwrite: helix/videos carries no category,
          // so the adapter emits gameNameRaw=null for every ended Twitch row.
          // A plain refresh therefore destroyed the broadcaster-set category
          // the moment a broadcast ended — only 3.3% of ended Twitch rows
          // still had one, against 100% of scheduled rows. A live category
          // switch still applies (a non-null incoming value always wins);
          // only "the source has nothing to say" now preserves what we know.
          gameNameRaw: sql`coalesce(excluded.game_name_raw, "stream"."game_name_raw")`,
          topicSlug: sql`excluded.topic_slug`,
          isHidden: unhideWhenUpstreamProvesVisible,
          hiddenReason: clearReasonWhenUpstreamProvesVisible,
          updatedAt: now,
        },
        // IS DISTINCT FROM (not <>) so a NULL on either side counts as a
        // difference — description, thumbnail_url, the three timestamps,
        // concurrent_viewers, topic_slug and game_name_raw are all nullable
        // and `NULL <> 'x'` is NULL, which would read as "no change".
        setWhere: sql`
          "stream"."title" IS DISTINCT FROM excluded.title
          OR "stream"."description" IS DISTINCT FROM excluded.description
          OR "stream"."status" IS DISTINCT FROM excluded.status
          OR ${evidenceActive ? sql`"stream"."youtube_evidence" IS DISTINCT FROM excluded.youtube_evidence` : sql`false`}
          OR "stream"."scheduled_start_at" IS DISTINCT FROM excluded.scheduled_start_at
          OR "stream"."actual_start_at" IS DISTINCT FROM ${writtenActualStartAt}
          OR "stream"."actual_end_at" IS DISTINCT FROM ${writtenActualEndAt}
          OR "stream"."thumbnail_url" IS DISTINCT FROM excluded.thumbnail_url
          OR "stream"."concurrent_viewers" IS DISTINCT FROM excluded.concurrent_viewers
          OR "stream"."has_archive" IS DISTINCT FROM excluded.has_archive
          OR "stream"."game_name_raw" IS DISTINCT FROM coalesce(excluded.game_name_raw, "stream"."game_name_raw")
          OR "stream"."topic_slug" IS DISTINCT FROM excluded.topic_slug
          OR "stream"."is_hidden" IS DISTINCT FROM ${unhideWhenUpstreamProvesVisible}
          OR "stream"."hidden_reason" IS DISTINCT FROM ${clearReasonWhenUpstreamProvesVisible}
        `,
      })
      .returning({
        id: stream.id,
        platformVideoId: stream.platformVideoId,
        status: stream.status,
      });

    // Resolve every snapshot entry to its stream id. RETURNING only yields
    // rows the statement actually inserted or updated, and the setWhere
    // above deliberately leaves no-op rows untouched — so a row that was
    // already up to date is simply absent from `upserted`. Fall back to the
    // pre-fetch for those. Without the fallback a live stream that happened
    // to report an unchanged viewer count would stop emitting viewer
    // snapshots, gapping the watch-page chart exactly the way a worker
    // outage does.
    const streamIdByVideoId = new Map<string, string>();
    for (const [platformVideoId, prev] of existingByVideoId) {
      streamIdByVideoId.set(platformVideoId, prev.id);
    }
    for (const row of upserted) {
      streamIdByVideoId.set(row.platformVideoId, row.id);
    }

    // Time-series viewer-count capture. Live streams that reported a
    // viewer count get one snapshot row per poll cycle; the watch-page
    // monitor uses these rows to draw the viewer line chart. ON CONFLICT
    // DO NOTHING covers the rare case of two writers landing on the same
    // (stream_id, sampled_at) microsecond (PK collision).
    const viewerSnapshotRows: { streamId: string; viewers: number }[] = [];
    for (const ps of streams) {
      if (ps.status !== 'live') continue;
      if (ps.concurrentViewers == null) continue;
      const streamId = streamIdByVideoId.get(ps.platformVideoId);
      if (!streamId) continue;
      viewerSnapshotRows.push({
        streamId,
        viewers: ps.concurrentViewers,
      });
    }
    if (viewerSnapshotRows.length > 0) {
      await dbi
        .insert(streamViewerSnapshot)
        .values(viewerSnapshotRows)
        .onConflictDoNothing();
    }

    // Build status-history rows for every transition. For brand-new rows
    // the previous status is null (first appearance). Driven off the
    // snapshot rather than off `upserted` for the same reason as the id map
    // above — a row the setWhere skipped never comes back from RETURNING.
    // (Such a row is unchanged by construction, status included, so it
    // would contribute no history row either way; iterating the snapshot
    // just keeps that independent of what the guard happens to compare.)
    const historyRows: { streamId: string; fromStatus: StreamStatus | null; toStatus: StreamStatus }[] = [];
    // Outbound Discord notifications ride the same transition set — computing
    // them here costs no extra read, and putting them in applyChannelSnapshot
    // rather than in the poll loop means the WebSub callback (the fast path
    // for YouTube) enqueues them too.
    const notifyRows: { streamId: string; kind: NotificationKind }[] = [];
    for (const ps of streams) {
      const streamId = streamIdByVideoId.get(ps.platformVideoId);
      if (!streamId) continue; // defensive; should never happen
      const prev = existingByVideoId.get(ps.platformVideoId);
      const fromStatus = prev ? prev.status : null;
      if (!prev) {
        // brand new
        historyRows.push({ streamId, fromStatus: null, toStatus: ps.status });
      } else if (prev.status !== ps.status) {
        historyRows.push({ streamId, fromStatus: prev.status, toStatus: ps.status });
      } else {
        continue; // no transition, nothing to announce
      }
      const kind = notificationKindForTransition({
        fromStatus,
        toStatus: ps.status,
        actualStartAt: ps.actualStartAt,
        scheduledStartAt: ps.scheduledStartAt,
        now,
      });
      const protectedHidden = evidenceActive && prev?.isHidden
        && !['youtube_no_show', 'upstream_gone'].includes(prev.hiddenReason ?? '');
      if (kind && !protectedHidden) notifyRows.push({ streamId, kind });
    }
    if (historyRows.length > 0) {
      await dbi.insert(streamStatusHistory).values(historyRows);
      result.transitions += historyRows.length;
    }
    if (notifyRows.length > 0) {
      // DO NOTHING against notification_outbox_stream_kind_unique: this is the
      // replay guard, not an error path. A stream re-crossing into `live`
      // after a flap resolves to the row we already sent.
      await dbi.insert(notificationOutbox).values(notifyRows).onConflictDoNothing();
    }
  }

  // Reconcile orphaned live rows.
  //
  // Twitch's /streams endpoint stops returning a broadcast the moment it
  // ends — there is no `actualEndTime` field on its way out. Without this
  // step a Twitch row that was `live` would stay `live` forever, even hours
  // after the broadcaster went offline. (YouTube doesn't have this problem
  // because the video stays in liveStreamingDetails with actualEndTime set.)
  //
  // We assume the snapshot fetch was authoritative — the caller only invokes
  // applyChannelSnapshot on a successful adapter response, so an empty
  // streams array is a real signal that nothing is live, not an API blip.
  if (args.skipOrphanReconciliation || evidenceActive) {
    return result;
  }
  const seenIds = new Set(streams.map((s) => s.platformVideoId));
  const orphaned = await dbi
    .select({
      id: stream.id,
      platformVideoId: stream.platformVideoId,
      actualStartAt: stream.actualStartAt,
    })
    .from(stream)
    .where(
      and(
        eq(stream.channelId, args.channelId),
        eq(stream.platform, args.platform),
        eq(stream.status, 'live'),
      ),
    );

  const now = new Date();
  for (const orphan of orphaned) {
    if (seenIds.has(orphan.platformVideoId)) continue;
    await dbi
      .update(stream)
      .set({ status: 'ended', actualEndAt: now, updatedAt: now })
      .where(eq(stream.id, orphan.id));
    await dbi.insert(streamStatusHistory).values({
      streamId: orphan.id,
      fromStatus: 'live',
      toStatus: 'ended',
    });
    result.transitions += 1;
    result.updated += 1;
    // A live card disappearing from the home rail is as visible as it gets.
    result.visibleChanges += 1;
  }

  return result;
}

/**
 * Adaptive poll interval based on what we observed in the snapshot. Used by
 * both the standard poll loop and the WebSub handler so a "channel pushed
 * a new live stream" event also tightens its subsequent polling cadence.
 *
 * Live streams get a 30-second interval. A scheduled stream that's within
 * ~5 min of starting (or recently overdue, see IMMINENT_LEAD_MS /
 * LATE_GIVE_UP_MS) is treated like live so the scheduled→live transition is
 * caught within ~30s — the homepage Live rail surfaces these as countdown
 * / "waiting for streamer" cards. Idle channels get 5 minutes — short
 * enough that a "channel just went live" transition is detected within ~5
 * min even if WebSub fails to deliver the notification. At ~30 idle channels
 * × 12 polls/hr × 24 hr × 3 quota units = ~26k YT units/day, comfortable
 * inside the 60k ceiling. The quota guard tightens further when usage
 * climbs.
 */
export function pickPollIntervalSeconds(args: {
  liveCount: number;
  scheduledCount: number;
  imminentScheduledCount: number;
}): number {
  if (args.liveCount > 0) return 30;
  if (args.imminentScheduledCount > 0) return 30;
  if (args.scheduledCount > 0) return 120;
  return 300;
}

function dayStartAtFixedOffset(now: Date, offsetMinutes: number): Date {
  const offsetMs = offsetMinutes * 60 * 1000;
  const shifted = new Date(now.getTime() + offsetMs);
  const shiftedUtcMidnight = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  );
  return new Date(shiftedUtcMidnight - offsetMs);
}

/** Look up a channel by its platform identifier. */
export async function findChannelByPlatformId(
  dbi: SnapshotDb,
  platform: Platform,
  platformChannelId: string,
): Promise<{ channelId: string; linkId: string } | null> {
  const rows = await dbi
    .select({ channelId: channelPlatformLink.channelId, linkId: channelPlatformLink.id })
    .from(channelPlatformLink)
    .where(
      and(
        eq(channelPlatformLink.platform, platform),
        eq(channelPlatformLink.platformChannelId, platformChannelId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}
