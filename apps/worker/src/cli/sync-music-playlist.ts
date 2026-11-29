/**
 * Sync the curated VSPO music playlist into the approved performance catalog.
 *
 * The generic seed-music command intentionally relies on title keywords and
 * therefore misses keyword-less music uploads. This job uses the playlist as
 * the music-membership signal, while still requiring an ended, visible stream
 * owned by an active+approved channel before it can create a performance.
 * External uploads without a local stream are logged and skipped; guessing a
 * primary channel would make the catalog attribution wrong.
 *
 * Usage:
 *   tsukimi-worker sync-music-playlist
 *   tsukimi-worker sync-music-playlist --dry-run
 */
import {
  and,
  channel,
  eq,
  inArray,
  isNull,
  performance,
  performancePerformer,
  song,
  sql,
  stream,
  type PerformanceType,
  type SongType,
} from '@tsukimi/db';
import { youtubeAdapter } from '@tsukimi/platform';

import { classifyMusicTitle } from '../lib/classify-music';
import { db } from '../lib/db';
import { log } from '../lib/log';
import { assertMusicPlaylistStore, type MusicPlaylistStore, type MusicPlaylistMetadata } from '../lib/music-playlist-store';
import { getQuotaSnapshot } from '../lib/quota';
import {
  findPlaylistPerformerIds,
  normalizePlaylistSongTitle,
  type MusicRosterEntry,
} from '../lib/music-metadata';

export const MUSIC_PLAYLIST_ID = 'PLramG4Q_c6EFJHvlR7cwCx7XaSv7B_jhX';

/**
 * Five YouTube units/day at most: one playlists.list plus four
 * playlistItems.list pages. The playlist is newest-first, so this bounded
 * window continues to catch additions without walking its full history.
 */
export const MUSIC_PLAYLIST_MAX_VIDEOS = 200;

export function inferPlaylistPerformanceType(title: string): PerformanceType {
  // The playlist itself establishes that this is a song. When its title does
  // not reveal cover-vs-original, `mv` describes the artifact without making
  // an unsupported song-ownership claim.
  return classifyMusicTitle(title)?.type ?? 'mv';
}

function isDryRun(): boolean {
  const args = process.argv.slice(3);
  for (const arg of args) {
    if (arg !== '--dry-run') throw new Error(`Unknown argument: ${arg}`);
  }
  return args.includes('--dry-run');
}

export async function runSyncMusicPlaylist({ signal, store }: { signal: AbortSignal; store?: MusicPlaylistStore }): Promise<void> {
  if (signal.aborted) return;
  if (store !== undefined) assertMusicPlaylistStore(store);
  const dryRun = isDryRun();

  // This is lower-priority than live polling. Do not spend even the bounded
  // five units once the shared YouTube ledger reaches a throttle mode.
  const quota = store ? await store.quotaSnapshot() : await getQuotaSnapshot();
  if (quota.mode !== 'normal') {
    log.warn('sync-music-playlist: quota throttle active, skipping', {
      mode: quota.mode,
      used: quota.unitsUsed,
      limit: quota.limit,
    });
    return;
  }

  const snapshot = await youtubeAdapter.fetchPlaylist(MUSIC_PLAYLIST_ID, {
    maxVideos: MUSIC_PLAYLIST_MAX_VIDEOS,
    signal,
  });
  if (signal.aborted) return;

  const videoIds = snapshot.videos.map((video) => video.videoId);
  if (videoIds.length === 0) {
    log.info('sync-music-playlist: playlist is empty', { playlistId: MUSIC_PLAYLIST_ID });
    return;
  }

  const candidates = store ? await store.candidates(videoIds, signal) : await db()
    .select({
      streamId: stream.id,
      channelId: stream.channelId,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      startAt: stream.actualStartAt,
      endAt: stream.actualEndAt,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .leftJoin(
      performance,
      and(
        eq(performance.platform, stream.platform),
        eq(performance.platformVideoId, stream.platformVideoId),
      ),
    )
    .where(
      and(
        eq(stream.platform, 'youtube'),
        inArray(stream.platformVideoId, videoIds),
        eq(stream.status, 'ended'),
        eq(stream.isHidden, false),
        eq(channel.isActive, true),
        eq(channel.reviewStatus, 'approved'),
        isNull(performance.id),
      ),
    );

  let inserted = 0;
  let songsCreated = 0;
  let performerLinksCreated = 0;
  if (!dryRun && candidates.length > 0) {
    const roster: MusicRosterEntry[] = store ? await store.roster(signal) : await db()
      .select({ id: channel.id, displayName: channel.displayName, aliases: channel.aliases })
      .from(channel)
      .where(and(eq(channel.isActive, true), eq(channel.reviewStatus, 'approved')));

    const metadata: MusicPlaylistMetadata[] = candidates.map((candidate) => {
      const performanceType = inferPlaylistPerformanceType(candidate.title);
      const songType: SongType = performanceType === 'original' ? 'original' : 'cover';
      const canonicalTitle =
        normalizePlaylistSongTitle(candidate.title) || candidate.title.trim().slice(0, 200);
      return {
        candidate,
        canonicalTitle,
        performanceType,
        songType,
        performerIds: findPlaylistPerformerIds(candidate.title, candidate.channelId, roster),
      };
    });

    const result = store ? await store.commit(metadata, signal) : await db().transaction(async (tx) => {
      const uniqueSongs = new Map(
        metadata.map((item) => [item.canonicalTitle.toLocaleLowerCase('en'), item]),
      );
      const titleKeys = [...uniqueSongs.keys()];
      const existingSongs = await tx
        .select({ id: song.id, canonicalTitle: song.canonicalTitle })
        .from(song)
        .where(inArray(sql<string>`lower(${song.canonicalTitle})`, titleKeys));
      const songIdByTitle = new Map(
        existingSongs.map((row) => [row.canonicalTitle.toLocaleLowerCase('en'), row.id]),
      );

      const missingSongs = [...uniqueSongs.entries()]
        .filter(([key]) => !songIdByTitle.has(key))
        .map(([key, item]) => ({ key, item }));
      if (missingSongs.length > 0) {
        const created = await tx
          .insert(song)
          .values(
            missingSongs.map(({ item }) => ({
              canonicalTitle: item.canonicalTitle,
              originalArtist: null,
              songType: item.songType,
              isVspoOriginal: item.songType === 'original',
            })),
          )
          .returning({ id: song.id, canonicalTitle: song.canonicalTitle });
        for (const row of created) {
          songIdByTitle.set(row.canonicalTitle.toLocaleLowerCase('en'), row.id);
        }
      }

      const rows = await tx
        .insert(performance)
        .values(
          metadata.map(({ candidate, canonicalTitle, performanceType }) => ({
            songId: songIdByTitle.get(canonicalTitle.toLocaleLowerCase('en'))!,
            primaryChannelId: candidate.channelId,
            platform: 'youtube' as const,
            platformVideoId: candidate.platformVideoId,
            performanceType,
            titleRaw: candidate.title,
            releasedAt: candidate.startAt,
            durationSeconds:
              candidate.startAt && candidate.endAt
                ? Math.max(
                    0,
                    Math.floor(
                      (candidate.endAt.getTime() - candidate.startAt.getTime()) / 1000,
                    ),
                  )
                : null,
            thumbnailUrl: candidate.thumbnailUrl,
            isArchivedStream: true,
            sourceStreamId: candidate.streamId,
            isActive: true,
            reviewStatus: 'approved' as const,
            classifierScore: null,
            classifierReason: 'playlist-backfill',
          })),
        )
        .onConflictDoNothing({
          target: [performance.platform, performance.platformVideoId],
        })
        .returning({ id: performance.id, platformVideoId: performance.platformVideoId });
      const performanceIdByVideo = new Map(
        rows.map((row) => [row.platformVideoId, row.id]),
      );
      const performerValues = metadata.flatMap(({ candidate, performerIds }) => {
        const performanceId = performanceIdByVideo.get(candidate.platformVideoId);
        if (!performanceId) return [];
        return performerIds.map((channelId) => ({
          performanceId,
          channelId,
          role: 'vocalist',
        }));
      });
      const performerRows =
        performerValues.length > 0
          ? await tx
              .insert(performancePerformer)
              .values(performerValues)
              .onConflictDoNothing()
              .returning({ performanceId: performancePerformer.performanceId })
          : [];

      return {
        inserted: rows.length,
        songsCreated: missingSongs.length,
        performerLinksCreated: performerRows.length,
      };
    });
    inserted = result.inserted;
    songsCreated = result.songsCreated;
    performerLinksCreated = result.performerLinksCreated;
  }

  log.info('sync-music-playlist: complete', {
    playlistId: snapshot.playlistId,
    playlistTitle: snapshot.title,
    inspected: snapshot.videos.length,
    eligibleMissing: candidates.length,
    inserted,
    songsCreated,
    performerLinksCreated,
    dryRun,
  });
}
