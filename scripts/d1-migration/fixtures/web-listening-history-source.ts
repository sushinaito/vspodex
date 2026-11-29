import {
  getDb,
  listeningEvent,
  performance,
  song,
  channel,
  eq,
  desc,
  sql,
} from '@tsukimi/db';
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
export const MAX_RECENT_PLAYS = 1000;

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
  const db = getDb();
  const sinceIso = new Date(Date.now() - DEBOUNCE_WINDOW_MS).toISOString();
  const durationMs = input.durationMs ?? null;

  try {
    return await db.transaction(async (tx) => {
      // Acquire in its own statement; the following READ COMMITTED statement
      // must see the previous writer's commit, including its recycled slot.
      const locks = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`listening-history:${userId}`}, 0)) AS acquired`);
      if (!locks[0]?.acquired) return false;
      // Keep the raw SQL path used in production (Drizzle row shaping failed
      // through the pooler). Only one scalar comes back across the network.
      const result = await tx.execute(sql`
        WITH recent AS MATERIALIZED (
          SELECT id, performance_id, song_id, track_key, played_at
          FROM listening_event WHERE user_id = ${userId}::uuid
          ORDER BY played_at DESC, id DESC LIMIT ${MAX_RECENT_PLAYS}
        ), dup AS (
          SELECT id FROM recent WHERE played_at >= ${sinceIso}::timestamptz AND (
            (${performanceId}::uuid IS NOT NULL AND performance_id = ${performanceId}::uuid)
            OR (${trackKey}::text IS NOT NULL AND track_key = ${trackKey}::text)
            OR (${songId}::uuid IS NOT NULL AND song_id = ${songId}::uuid)
          ) LIMIT 1
        ), slot AS (
          SELECT id FROM recent ORDER BY played_at DESC, id DESC OFFSET ${MAX_RECENT_PLAYS - 1} LIMIT 1
        ), allowed AS (
          SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM dup)
            AND (SELECT COUNT(*) FROM recent WHERE played_at >= ${sinceIso}::timestamptz) < 60
        ), recycled AS (
          UPDATE listening_event SET performance_id = ${performanceId}::uuid,
            song_id = ${songId}::uuid, track_key = ${trackKey}::text,
            duration_ms = ${durationMs}::integer, played_at = now()
          WHERE id IN (SELECT id FROM slot) AND EXISTS (SELECT 1 FROM allowed)
          RETURNING id
        ), inserted AS (
          INSERT INTO listening_event (user_id, performance_id, song_id, track_key, duration_ms)
          SELECT ${userId}::uuid, ${performanceId}::uuid, ${songId}::uuid, ${trackKey}::text, ${durationMs}::integer
          WHERE NOT EXISTS (SELECT 1 FROM slot) AND EXISTS (SELECT 1 FROM allowed)
          RETURNING id
        )
        SELECT ((SELECT COUNT(*) FROM inserted) + (SELECT COUNT(*) FROM recycled))::int AS inserted
      `);
      return (result as unknown as { inserted: number }[])[0]?.inserted === 1;
    });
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

  const db = getDb();
  const cap = Math.max(1, Math.min(100, limit));

  try {
    const rows = await db
      .select({
        id: listeningEvent.id,
        playedAt: listeningEvent.playedAt,
        eventPerformanceId: listeningEvent.performanceId,
        eventSongId: listeningEvent.songId,
        trackKey: listeningEvent.trackKey,
        performanceId: performance.id,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        durationSeconds: performance.durationSeconds,
        canonicalTitle: song.canonicalTitle,
        songId: song.id,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelAccentColor: channel.accentColor,
      })
      .from(listeningEvent)
      .leftJoin(performance, eq(performance.id, listeningEvent.performanceId))
      .leftJoin(song, eq(song.id, performance.songId))
      .leftJoin(channel, eq(channel.id, performance.primaryChannelId))
      .where(eq(listeningEvent.userId, userId))
      .orderBy(desc(listeningEvent.playedAt))
      .limit(cap);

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
