import { getListeningHistoryStore } from '@/lib/listening-history/store';
export { MAX_RECENT_PLAYS } from '@/lib/listening-history/store';
import { consume } from '@/lib/security/rate-limit';
import type { Platform } from '@tsukimi/db';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { isUndefinedTableError } from '@/lib/db/undefined-table';

/**
 * One row in the "Recently played" rail. Shape mirrors `MusicTrackRow` so the
 * rail can reuse the same thumbnail / channel rendering as the rest of the
 * music surfaces — but lifted into its own module so we don't extend
 * `lib/music/queries.ts` (which the spec keeps off-limits for this PR).
 */
export interface RecentlyPlayedItem {
  id: string;
  playedAt: Date;
  performanceId: string | null;
  songId: string | null;
  trackKey: string | null;
  /** Display title — song.canonical_title when assigned, else performance.title_raw, else trackKey. */
  title: string;
  thumbnailUrl: string | null;
  platform: Platform | null;
  platformVideoId: string | null;
  durationSeconds: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    accentColor: string | null;
  } | null;
}

interface RecordPlayInput {
  userId: string;
  performanceId?: string | null;
  songId?: string | null;
  trackKey?: string | null;
  durationMs?: number | null;
}

/**
 * 5-minute dedup window. The bridge fires recordPlay on every play start, and
 * rapid pause/resume + auto-queue-next can produce a flurry of starts on the
 * same performance within seconds; we don't want that to bloat the history.
 * Tunable here without a DB migration.
 */
const DEBOUNCE_WINDOW_MS = 5 * 60 * 1000;

/** Best-effort recent history: deduplicate for five minutes and recycle the
 * oldest of 1,000 recent slots. Existing larger histories are not deleted, but
 * cannot grow through this writer. Contention and failures never stop playback.
 */
export async function recordPlay(input: RecordPlayInput): Promise<boolean> {
  const { userId } = input;
  if (!userId) return false;

  const performanceId = input.performanceId ?? null;
  const songId = input.songId ?? null;
  const trackKey = input.trackKey ?? null;
  // Nothing to record — we need at least one identifier to be useful.
  if (!performanceId && !songId && !trackKey) return false;

  if (!consume(`listening-history:${userId}`, 60, DEBOUNCE_WINDOW_MS).allowed) return false;
  const store = getListeningHistoryStore();
  const sinceIso = new Date(Date.now() - DEBOUNCE_WINDOW_MS).toISOString();
  const durationMs = input.durationMs ?? null;

  try {
    return await store.record({userId,performanceId,songId,trackKey,durationMs,sinceIso});
  } catch (err) {
    if (isUndefinedTableError(err)) return false;
    console.warn('[listening-history] recordPlay failed', err);
    return false;
  }
}

/**
 * Recently-played items for the rail. Joined to performance / song / channel
 * so each row has enough metadata to render with a thumbnail and artist
 * line. Rows whose target performance has been deactivated or rejected
 * since the play happened still surface — the user did listen to it; the
 * rail simply links out using whatever metadata survives. Tracks recorded
 * via the trackKey-only path (orphan / local-player plays) come back with
 * channel=null and only the trackKey as a display fallback.
 *
 * Best-effort: returns [] when the table doesn't exist yet so the rail
 * gracefully renders the empty state during the staged-migration window.
 */
export async function listRecentlyPlayed(
  userId: string,
  limit = 20,
): Promise<RecentlyPlayedItem[]> {
  if (skipBuildTimeQuery()) return [];
  if (!userId) return [];

  const store = getListeningHistoryStore();
  const cap = Math.max(1, Math.min(100, limit));

  try {
    const rows = await store.list(userId,cap);

    return rows.map((r) => ({
      id: r.id,
      playedAt: r.playedAt,
      performanceId: r.eventPerformanceId,
      songId: r.eventSongId ?? r.songId,
      trackKey: r.trackKey,
      title: r.canonicalTitle ?? r.titleRaw ?? r.trackKey ?? 'Unknown',
      thumbnailUrl: r.thumbnailUrl,
      platform: r.platform ?? null,
      platformVideoId: r.platformVideoId ?? null,
      durationSeconds: r.durationSeconds ?? null,
      channel: r.channelId
        ? {
            id: r.channelId,
            slug: r.channelSlug!,
            displayName: r.channelDisplayName!,
            avatarUrl: r.channelAvatarUrl,
            accentColor: r.channelAccentColor,
          }
        : null,
    }));
  } catch (err) {
    if (isUndefinedTableError(err)) return [];
    console.warn('[listening-history] listRecentlyPlayed failed', err);
    return [];
  }
}
