import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ListeningHistoryStore} from './d1-store';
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
import type { DB, Platform } from '@tsukimi/db';

export const MAX_RECENT_PLAYS=1000;
export interface ListeningRecord {userId:string;performanceId:string|null;songId:string|null;trackKey:string|null;durationMs:number|null;sinceIso:string}
export interface ListeningRow {
  id:string;playedAt:Date;eventPerformanceId:string|null;eventSongId:string|null;trackKey:string|null;
  performanceId:string|null;platform:Platform|null;platformVideoId:string|null;titleRaw:string|null;
  thumbnailUrl:string|null;durationSeconds:number|null;canonicalTitle:string|null;songId:string|null;
  channelId:string|null;channelSlug:string|null;channelDisplayName:string|null;channelAvatarUrl:string|null;channelAccentColor:string|null;
}
export interface ListeningHistoryStore {
  record(input:ListeningRecord):Promise<boolean>;
  list(userId:string,limit:number):Promise<ListeningRow[]>;
}
export function getListeningHistoryStore():ListeningHistoryStore {return getNativeWebStore(createD1ListeningHistoryStore)??createPostgresListeningHistoryStore();}
/** Source lock and following READ COMMITTED statement remain separate. */
export function createPostgresListeningHistoryStore(db:DB=getDb()):ListeningHistoryStore {
  return {
    async record({userId,performanceId,songId,trackKey,durationMs,sinceIso}) {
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
    },
    async list(userId,cap) {
      return db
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
    },
  };
}
