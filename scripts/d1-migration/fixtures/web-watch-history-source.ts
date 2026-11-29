import {
  getDb,
  streamWatchProgress,
  stream,
  channel,
  eq,
  and,
  desc,
  gte,
  inArray,
  lt,
  sql,
} from '@tsukimi/db';
import type { Platform } from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError } from '@/lib/db/undefined-table';
import {
  ARCHIVE_RANGE_DAYS,
  type ArchiveFilterState,
} from '@/lib/streams/archive-filters';

/**
 * A stream is treated as finished once the viewer's high-water mark reaches
 * this fraction of the reported duration. Matches the usual "you've seen it"
 * threshold and, more practically, keeps end-cards and outros from leaving
 * every archive stuck at 97%.
 */
const COMPLETION_RATIO = 0.95;

/**
 * Below this, resuming is worse than starting over — the viewer barely began.
 * The /history row falls back to a plain "watch" link instead of offering a
 * resume point, and the upsert refuses to let a position this small overwrite
 * a stored one above it.
 */
const MIN_RESUME_SECONDS = 30;

/**
 * A restart only takes over a stored resume point once it has gotten this far
 * in. The old guard protected just the first {@link MIN_RESUME_SECONDS}, but
 * the first heartbeat lands at exactly the 30s dwell mark — so on a platform
 * once playback starts (for example, after Twitch's native play click) the
 * second beat reported ~58s and clobbered a 55-minute resume point the viewer
 * never chose to abandon. Five minutes is long enough to mean "deliberately rewatching",
 * and a stored point within {@link MIN_RESUME_SECONDS} of the incoming beat
 * still updates freely — the delta clause below only shields points
 * meaningfully deeper than where the restart has reached.
 */
const RESTART_TAKEOVER_SECONDS = 300;

/**
 * And within this much of the end there is nothing left to resume into, so
 * the row offers a rewatch-from-start link rather than dropping the viewer on
 * the end card.
 */
const END_TAIL_SECONDS = 15;

export interface WatchHistoryItem {
  id: string;
  positionSeconds: number | null;
  maxPositionSeconds: number | null;
  durationSeconds: number | null;
  firstWatchedAt: Date;
  lastWatchedAt: Date;
  /** Fraction 0..1 of the archive watched, or null when duration is unknown. */
  progressRatio: number | null;
  completed: boolean;
  /** Seconds to resume from, or null when resuming isn't useful. */
  resumeSeconds: number | null;
  stream: {
    id: string;
    title: string;
    thumbnailUrl: string | null;
    platform: Platform;
    platformVideoId: string;
    status: 'scheduled' | 'live' | 'ended';
  };
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    accentColor: string | null;
  };
}

interface RecordWatchProgressInput {
  userId: string;
  streamId: string;
  /** NULL for live streams — see the table comment in the migration. */
  positionSeconds: number | null;
  durationSeconds: number | null;
}

/**
 * Upsert this viewer's progress on one stream.
 *
 * Best-effort by contract: callers MUST NOT surface a failure to the UI.
 * Playback keeps working even when the history pipeline is broken, and a
 * missing table during the staged-migration window is a silent no-op rather
 * than a 500 on every heartbeat. Mirrors the discipline in
 * `lib/listening-history/queries.ts`.
 *
 * `max_position_seconds` uses GREATEST so re-opening the first minute of an
 * archive can move the resume point backwards (which is what the viewer
 * asked for) without moving the high-water mark backwards (which would
 * un-finish a stream they already completed).
 */
export async function recordWatchProgress(
  input: RecordWatchProgressInput,
): Promise<boolean> {
  const { userId, streamId } = input;
  if (!userId || !streamId) return false;

  const position = normalizeSeconds(input.positionSeconds);
  const duration = normalizeSeconds(input.durationSeconds);

  const db = getDb();
  try {
    await db.execute(sql`
      INSERT INTO stream_watch_progress
        (user_id, stream_id, position_seconds, max_position_seconds, duration_seconds)
      VALUES (
        ${userId}::uuid,
        ${streamId}::uuid,
        ${position}::integer,
        ${position}::integer,
        ${duration}::integer
      )
      ON CONFLICT (user_id, stream_id) DO UPDATE SET
        -- Guard the resume point against being erased by a fresh open.
        --
        -- Opening an archive from the feed mounts the player at 0:00, and the
        -- heartbeat faithfully reports the opening minutes — which used to
        -- overwrite a real resume point, so a stream the viewer had watched
        -- 55 minutes into came back offering nothing. A beat inside the
        -- restart window means "just opened this", not "abandoned the old
        -- spot", so it may not pull a stored point that sits meaningfully
        -- deeper. Once the restart passes the window it takes over — that is
        -- a deliberate rewatch — and last_watched_at advances either way.
        position_seconds     = CASE
          WHEN EXCLUDED.position_seconds IS NULL
            THEN stream_watch_progress.position_seconds
          WHEN EXCLUDED.position_seconds < ${RESTART_TAKEOVER_SECONDS}
               AND COALESCE(stream_watch_progress.position_seconds, 0)
                   >= EXCLUDED.position_seconds + ${MIN_RESUME_SECONDS}
            THEN stream_watch_progress.position_seconds
          ELSE EXCLUDED.position_seconds
        END,
        -- GREATEST only when the incoming beat actually carries a position.
        -- COALESCE(...,0) on both sides used to fabricate a 0 high-water mark
        -- for live rows, which have no position by design; production rows
        -- came back with max_position_seconds = 0 instead of NULL.
        max_position_seconds = CASE
          WHEN EXCLUDED.max_position_seconds IS NULL
            THEN stream_watch_progress.max_position_seconds
          ELSE GREATEST(
            COALESCE(stream_watch_progress.max_position_seconds, EXCLUDED.max_position_seconds),
            EXCLUDED.max_position_seconds
          )
        END,
        -- Keep the last non-null duration: a heartbeat fired before the
        -- player finished its handshake reports null, and overwriting a
        -- known duration with that would blank the progress bar.
        duration_seconds     = COALESCE(EXCLUDED.duration_seconds, stream_watch_progress.duration_seconds),
        last_watched_at      = now()
    `);
    return true;
  } catch (err) {
    if (isUndefinedTableError(err)) return false;
    console.warn('[watch-history] recordWatchProgress failed', err);
    return false;
  }
}

/**
 * The stored resume point for one stream, or null when there is nothing worth
 * resuming into. Read on the watch page to decide whether to offer the
 * "continue watching" prompt.
 *
 * Best-effort like the rest of this module: a failure here must not take the
 * watch page down, so it returns null rather than throwing.
 */
export async function getWatchProgress(
  userId: string,
  streamId: string,
): Promise<{ resumeSeconds: number; durationSeconds: number | null } | null> {
  if (!userId || !streamId) return null;
  const db = getDb();
  try {
    const rows = await db
      .select({
        positionSeconds: streamWatchProgress.positionSeconds,
        durationSeconds: streamWatchProgress.durationSeconds,
      })
      .from(streamWatchProgress)
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(streamWatchProgress.streamId, streamId),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (!row) return null;
    const resume = resumePoint(row.positionSeconds, row.durationSeconds);
    if (resume == null) return null;
    return { resumeSeconds: resume, durationSeconds: row.durationSeconds };
  } catch (err) {
    if (isUndefinedTableError(err)) return null;
    console.warn('[watch-history] getWatchProgress failed', err);
    return null;
  }
}

/**
 * This viewer's history, newest first. Hidden streams are excluded — a stream
 * pulled from the site (wrong channel, takedown) should not resurface here.
 *
 * Returns [] rather than throwing when the table doesn't exist yet, so the
 * page renders its empty state during the staged-migration window.
 */
/**
 * The watch history's filter predicate.
 *
 * Deliberately NOT `buildArchiveFilterConditions` from `lib/streams/queries`.
 * Every other surface's `?range=`/`?year=`/`?from=` compares
 * `stream.actual_end_at` — when the broadcast finished. Here the same params
 * mean when YOU watched, so they compare
 * `stream_watch_progress.last_watched_at`. `HISTORY_FACETS.timeBasis` declares
 * that difference; this function is where it is honoured. Sharing the other
 * builder would silently filter history by broadcast date, which looks almost
 * right and is wrong.
 */
function historyFilters(f: ArchiveFilterState): SQL[] {
  const out: SQL[] = [];
  const watched = streamWatchProgress.lastWatchedAt;
  if (f.from && f.to) {
    const start = new Date(`${f.from}T00:00:00.000Z`);
    const end = new Date(`${f.to}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    out.push(gte(watched, start), lt(watched, end));
  } else if (f.year !== null) {
    out.push(
      gte(watched, new Date(Date.UTC(f.year, 0, 1))),
      lt(watched, new Date(Date.UTC(f.year + 1, 0, 1))),
    );
  } else if (f.range) {
    out.push(gte(watched, new Date(Date.now() - ARCHIVE_RANGE_DAYS[f.range] * 86_400_000)));
  }
  if (f.platform) out.push(eq(stream.platform, f.platform));
  if (f.members.length > 0) out.push(inArray(channel.slug, f.members));
  return out;
}

/** Sort order. `new`/`old` are about when you watched, not when it aired —
 *  the same reasoning as the time filter above. */
function historyOrderBy(sort: ArchiveFilterState['sort']): SQL[] {
  switch (sort) {
    case 'old':
      return [sql`${streamWatchProgress.lastWatchedAt} ASC`];
    case 'long':
      return [
        sql`${streamWatchProgress.durationSeconds} DESC NULLS LAST`,
        sql`${streamWatchProgress.lastWatchedAt} DESC`,
      ];
    default:
      return [sql`${streamWatchProgress.lastWatchedAt} DESC`];
  }
}

/** How many history rows match the current filters — the header count and
 *  the pager both need it. */
export async function countWatchHistory(
  userId: string,
  filters: ArchiveFilterState,
): Promise<number> {
  if (skipBuildTimeQuery()) return 0;
  if (!userId) return 0;
  const db = getDb();
  try {
    const rows = await db
      .select({ total: sql<number>`COUNT(*)::int` })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(stream.isHidden, false),
          ...historyFilters(filters),
        ),
      );
    return Number(rows[0]?.total ?? 0);
  } catch {
    return 0;
  }
}

/** Channels present in this user's history, for the member dropdown. Counts
 *  are real here — unlike a follow list, "how many of these did I watch" is
 *  a number the viewer can act on. */
export async function listWatchHistoryChannels(
  userId: string,
): Promise<{ slug: string; displayName: string; avatarUrl: string | null; country: string | null; count: number }[]> {
  if (skipBuildTimeQuery()) return [];
  if (!userId) return [];
  const db = getDb();
  try {
    const rows = await db
      .select({
        slug: channel.slug,
        displayName: channel.displayName,
        avatarUrl: channel.avatarUrl,
        country: channel.country,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(and(eq(streamWatchProgress.userId, userId), eq(stream.isHidden, false)))
      .groupBy(channel.id)
      .orderBy(sql`COUNT(*) DESC`);
    return rows.map((r) => ({
      slug: r.slug,
      displayName: r.displayName,
      avatarUrl: r.avatarUrl,
      country: r.country,
      count: Number(r.count),
    }));
  } catch {
    return [];
  }
}

export async function listWatchHistory(
  userId: string,
  opts: { limit?: number; offset?: number; filters?: ArchiveFilterState } = {},
): Promise<WatchHistoryItem[]> {
  if (skipBuildTimeQuery()) return [];
  if (!userId) return [];

  const db = getDb();
  const cap = Math.max(1, Math.min(500, opts.limit ?? 200));
  const filters = opts.filters;

  try {
    const rows = await db
      .select({
        id: streamWatchProgress.id,
        positionSeconds: streamWatchProgress.positionSeconds,
        maxPositionSeconds: streamWatchProgress.maxPositionSeconds,
        durationSeconds: streamWatchProgress.durationSeconds,
        firstWatchedAt: streamWatchProgress.firstWatchedAt,
        lastWatchedAt: streamWatchProgress.lastWatchedAt,
        streamId: stream.id,
        streamTitle: stream.title,
        streamThumbnailUrl: stream.thumbnailUrl,
        streamPlatform: stream.platform,
        streamPlatformVideoId: stream.platformVideoId,
        streamStatus: stream.status,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
      })
      .from(streamWatchProgress)
      .innerJoin(stream, eq(stream.id, streamWatchProgress.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .where(
        and(
          eq(streamWatchProgress.userId, userId),
          eq(stream.isHidden, false),
          ...(filters ? historyFilters(filters) : []),
        ),
      )
      .orderBy(...(filters ? historyOrderBy(filters.sort) : [desc(streamWatchProgress.lastWatchedAt)]))
      .limit(cap)
      .offset(opts.offset ?? 0);

    return rows.map((r) => {
      const duration = r.durationSeconds;
      const high = r.maxPositionSeconds;
      const progressRatio =
        duration != null && duration > 0 && high != null
          ? Math.min(1, high / duration)
          : null;
      const completed = progressRatio != null && progressRatio >= COMPLETION_RATIO;

      return {
        id: r.id,
        positionSeconds: r.positionSeconds,
        maxPositionSeconds: r.maxPositionSeconds,
        durationSeconds: duration,
        firstWatchedAt: r.firstWatchedAt,
        lastWatchedAt: r.lastWatchedAt,
        progressRatio,
        completed,
        resumeSeconds: resumePoint(r.positionSeconds, duration),
        stream: {
          id: r.streamId,
          title: r.streamTitle,
          thumbnailUrl: r.streamThumbnailUrl,
          platform: r.streamPlatform,
          platformVideoId: r.streamPlatformVideoId,
          status: r.streamStatus,
        },
        channel: {
          id: r.channelId,
          slug: r.channelSlug,
          displayName: r.channelDisplayName,
          avatarUrl: r.channelAvatarUrl,
          accentColor: r.channelAccentColor,
        },
      };
    });
  } catch (err) {
    if (isUndefinedTableError(err)) return [];
    console.warn('[watch-history] listWatchHistory failed', err);
    return [];
  }
}

/** Drop one entry. Scoped by userId so an id from another account is a no-op. */
export async function deleteWatchHistoryEntry(userId: string, id: string): Promise<void> {
  const db = getDb();
  await db
    .delete(streamWatchProgress)
    .where(and(eq(streamWatchProgress.userId, userId), eq(streamWatchProgress.id, id)));
}

/** Wipe this viewer's entire history. */
export async function clearWatchHistory(userId: string): Promise<void> {
  const db = getDb();
  await db.delete(streamWatchProgress).where(eq(streamWatchProgress.userId, userId));
}

/**
 * Where a "resume" link should land, or null when resuming isn't useful:
 * barely started, or already at the end (where the viewer wants a rewatch,
 * not the end card).
 */
export function resumePoint(
  positionSeconds: number | null,
  durationSeconds: number | null,
): number | null {
  if (positionSeconds == null || positionSeconds < MIN_RESUME_SECONDS) return null;
  if (durationSeconds != null && positionSeconds >= durationSeconds - END_TAIL_SECONDS) {
    return null;
  }
  return positionSeconds;
}

function normalizeSeconds(value: number | null): number | null {
  if (value == null || !Number.isFinite(value) || value < 0) return null;
  // 24h ceiling: longer than any real broadcast, and it keeps a bogus client
  // value from overflowing the integer column.
  return Math.min(86_400, Math.floor(value));
}
