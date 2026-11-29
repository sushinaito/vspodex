import type { Platform } from '@tsukimi/db';
import { getWatchHistoryStore } from '@/lib/watch-history/store';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError } from '@/lib/db/undefined-table';
import type { ArchiveFilterState } from '@/lib/streams/archive-filters';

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

  const store = getWatchHistoryStore();
  try {
    await store.record({userId,streamId,position,duration});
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
  const store = getWatchHistoryStore();
  try {
    const rows = await store.get(userId,streamId);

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

/** How many history rows match the current filters — the header count and
 *  the pager both need it. */
export async function countWatchHistory(
  userId: string,
  filters: ArchiveFilterState,
): Promise<number> {
  if (skipBuildTimeQuery()) return 0;
  if (!userId) return 0;
  const store = getWatchHistoryStore();
  try {
    return await store.count(userId,filters);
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
  const store = getWatchHistoryStore();
  try {
    return await store.channels(userId);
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

  const store = getWatchHistoryStore();
  const cap = Math.max(1, Math.min(500, opts.limit ?? 200));
  const filters = opts.filters;

  try {
    const rows = await store.list(userId,{limit:cap,offset:opts.offset??0,filters});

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
  const store = getWatchHistoryStore();
  await store.delete(userId,id);
}

/** Wipe this viewer's entire history. */
export async function clearWatchHistory(userId: string): Promise<void> {
  const store = getWatchHistoryStore();
  await store.clear(userId);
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
