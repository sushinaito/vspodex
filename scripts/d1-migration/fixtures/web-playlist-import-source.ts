'use server';

import { randomBytes } from 'node:crypto';
import { siteUrl } from '@/lib/site-meta';
import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import {
  and,
  asc,
  channel,
  eq,
  getDb,
  inArray,
  performance,
  song,
  stream,
  userPlaylist,
  userPlaylistItem,
  userProfile,
  visibleChannel,
  visibleStream,
  type Platform,
  type UserPlaylistType,
  type UserPlaylistVisibility,
} from '@tsukimi/db';
import { PlatformError, youtubeAdapter } from '@tsukimi/platform';
import { getSession } from '@/lib/auth/session';
import { consume } from '@/lib/security/rate-limit';
import { ensureYouTubeQuotaTracking, hasYouTubeQuotaHeadroom } from '@/lib/youtube/quota';
import type {
  MusicPlaylistTrack,
  PlaylistImportResult,
  PlaylistSharingState,
  SharedMusicPlaylist,
  YouTubePlaylistImportPreview,
} from '@/lib/playlists/types';
import type { ActionResult } from '../kernel';
import {
  getOwnedPlaylist,
  importResolvedPlaylist,
  maxItemsForType,
  MAX_MUSIC_PLAYLIST_ITEMS,
  MAX_STREAM_PLAYLIST_ITEMS,
  PlaylistDescriptionSchema,
  PlaylistNameSchema,
  PlaylistTypeSchema,
  PlaylistVisibilitySchema,
  RepeatModeSchema,
  ShareTokenSchema,
  UuidSchema,
} from './shared';

const MAX_IMPORTED_JSON_BYTES = 250_000;
// Per-user budget for the two actions that spend shared YouTube quota. See
// youtubeImportGate for why these are much tighter than the other playlist
// actions' limits.
const YOUTUBE_IMPORT_LIMIT_PER_WINDOW = 20;
const YOUTUBE_IMPORT_WINDOW_MS = 60 * 60 * 1000;
const PlatformSchema = z.enum(['youtube', 'twitch']);
const PlaylistImportTargetSchema = z.object({
  mode: z.enum(['new', 'append']).default('new'),
  playlistId: UuidSchema.optional(),
});
const PlaylistExportItemSchema = z.object({
  kind: PlaylistTypeSchema.optional(),
  platform: PlatformSchema,
  platformVideoId: z.string().trim().min(1).max(160),
  title: z.string().trim().max(300).optional(),
});
const PlaylistExportSchema = z.object({
  version: z.literal(1),
  source: z.literal('tsubaki').optional(),
  playlist: z.object({
    playlistType: PlaylistTypeSchema,
    name: PlaylistNameSchema,
    description: PlaylistDescriptionSchema.optional(),
    repeatMode: RepeatModeSchema.optional(),
    shuffleEnabled: z.boolean().optional(),
    items: z.array(PlaylistExportItemSchema).max(MAX_MUSIC_PLAYLIST_ITEMS),
  }),
});
export async function updateMusicPlaylistSharingAction(
  playlistId: string,
  input: { visibility: UserPlaylistVisibility; description?: string | null },
): Promise<ActionResult<PlaylistSharingState>> {
  const parsed = z.object({
    playlistId: UuidSchema,
    visibility: PlaylistVisibilitySchema,
    description: PlaylistDescriptionSchema.optional(),
  }).safeParse({ playlistId, ...input });
  if (!parsed.success) return { ok: false, error: 'Invalid sharing settings.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };

  const db = getDb();
  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'music');
  if (!playlist) return { ok: false, error: 'Playlist not found.' };

  const now = new Date();
  const shareToken = parsed.data.visibility === 'unlisted'
    ? playlist.shareToken ?? await generateShareToken()
    : null;

  const rows = await db
    .update(userPlaylist)
    .set({
      description: parsed.data.description ?? null,
      visibility: parsed.data.visibility,
      shareToken,
      publishedAt: parsed.data.visibility === 'unlisted' ? now : null,
      updatedAt: now,
    })
    .where(and(eq(userPlaylist.id, parsed.data.playlistId), eq(userPlaylist.userId, session.profile.id), eq(userPlaylist.playlistType, 'music')))
    .returning({
      visibility: userPlaylist.visibility,
      shareToken: userPlaylist.shareToken,
      description: userPlaylist.description,
      publishedAt: userPlaylist.publishedAt,
    });

  const row = rows[0];
  if (!row) return { ok: false, error: 'Playlist not found.' };
  revalidatePath('/playlist');
  revalidatePublicPath('/music');
  if (row.shareToken) revalidatePath(`/playlist/shared/${row.shareToken}`);
  return {
    ok: true,
    data: {
      visibility: row.visibility,
      shareToken: row.shareToken,
      shareUrl: row.shareToken ? shareUrlForToken(row.shareToken) : null,
      description: row.description,
      publishedAt: row.publishedAt?.toISOString() ?? null,
    },
  };
}

export async function getSharedMusicPlaylistAction(token: string): Promise<ActionResult<SharedMusicPlaylist>> {
  const parsed = ShareTokenSchema.safeParse(token);
  if (!parsed.success) return { ok: false, error: 'Invalid share link.' };
  const shared = await readSharedMusicPlaylist(parsed.data);
  if (!shared) return { ok: false, error: 'Playlist is not available.' };
  return { ok: true, data: shared };
}

export async function importSharedMusicPlaylistAction(token: string): Promise<ActionResult<PlaylistImportResult>> {
  const parsed = ShareTokenSchema.safeParse(token);
  if (!parsed.success) return { ok: false, error: 'Invalid share link.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const shared = await readSharedMusicPlaylist(parsed.data);
  if (!shared) return { ok: false, error: 'Playlist is not available.' };

  const result = await importResolvedPlaylist(session.profile.id, {
    playlistType: 'music',
    name: shared.name,
    description: shared.description,
    repeatMode: shared.repeatMode,
    shuffleEnabled: shared.shuffleEnabled,
    importSource: 'tsubaki_share',
    target: { mode: 'new' },
    itemIds: shared.items.map((item) => item.id),
  });
  if (!result.ok) return result;
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return result;
}
export async function importPlaylistJsonAction(
  rawJson: string,
  targetInput: { mode?: 'new' | 'append'; playlistId?: string } = { mode: 'new' },
): Promise<ActionResult<PlaylistImportResult>> {
  if (rawJson.length > MAX_IMPORTED_JSON_BYTES) {
    return { ok: false, error: 'Playlist file is too large.' };
  }
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'Invalid JSON file.' };
  }
  const parsed = PlaylistExportSchema.safeParse(parsedJson);
  const target = PlaylistImportTargetSchema.safeParse(targetInput);
  if (!parsed.success || !target.success) return { ok: false, error: 'Invalid playlist file.' };
  if (target.data.mode === 'append' && !target.data.playlistId) {
    return { ok: false, error: 'Choose a playlist to append to.' };
  }

  const playlistType = parsed.data.playlist.playlistType;
  const maxItems = maxItemsForType(playlistType);
  const refs = parsed.data.playlist.items.slice(0, maxItems).map((item) => ({
    platform: item.platform,
    platformVideoId: item.platformVideoId,
    sourceTitle: item.title ?? null,
  }));
  const resolved = playlistType === 'music'
    ? await resolveMusicRefs(refs)
    : await resolveStreamRefs(refs);

  if (resolved.itemIds.length === 0) {
    return { ok: false, error: 'No matching songs or pages were found.' };
  }

  const result = await importResolvedPlaylist(session.profile.id, {
    playlistType,
    name: parsed.data.playlist.name,
    description: parsed.data.playlist.description ?? null,
    repeatMode: parsed.data.playlist.repeatMode ?? 'all',
    shuffleEnabled: parsed.data.playlist.shuffleEnabled ?? false,
    importSource: 'json',
    target: target.data,
    itemIds: resolved.itemIds,
  });
  if (!result.ok) return result;
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return {
    ok: true,
    data: {
      ...result.data,
      skipped: result.data.skipped + resolved.skipped,
    },
  };
}

export async function previewYouTubePlaylistImportAction(
  input: string,
  playlistType: UserPlaylistType = 'music',
): Promise<ActionResult<YouTubePlaylistImportPreview>> {
  const parsed = z.object({
    input: z.string().trim().min(1).max(500),
    playlistType: PlaylistTypeSchema,
  }).safeParse({ input, playlistType });
  if (!parsed.success) return { ok: false, error: 'Invalid YouTube playlist URL.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const gated = await youtubeImportGate(session.profile.id);
  if (gated) return gated;

  try {
    ensureYouTubeQuotaTracking();
    const snapshot = await youtubeAdapter.fetchPlaylist(parsed.data.input, {
      maxVideos: maxItemsForType(parsed.data.playlistType),
    });
    const refs = snapshot.videos.map((video) => ({
      platform: 'youtube' as const,
      platformVideoId: video.videoId,
      sourceTitle: video.title,
    }));
    const resolved = parsed.data.playlistType === 'music'
      ? await resolveMusicRefs(refs)
      : await resolveStreamRefs(refs);

    return {
      ok: true,
      data: {
        playlistId: snapshot.playlistId,
        sourceTitle: snapshot.title,
        playlistType: parsed.data.playlistType,
        total: snapshot.videos.length,
        matched: resolved.preview.length,
        skipped: resolved.skipped,
        items: resolved.preview,
      },
    };
  } catch (err) {
    return { ok: false, error: youtubeImportError(err) };
  }
}

export async function confirmYouTubePlaylistImportAction(
  input: string,
  playlistType: UserPlaylistType = 'music',
  targetInput: { mode?: 'new' | 'append'; playlistId?: string } = { mode: 'new' },
): Promise<ActionResult<PlaylistImportResult>> {
  const parsed = z.object({
    input: z.string().trim().min(1).max(500),
    playlistType: PlaylistTypeSchema,
  }).safeParse({ input, playlistType });
  const target = PlaylistImportTargetSchema.safeParse(targetInput);
  if (!parsed.success || !target.success) return { ok: false, error: 'Invalid YouTube playlist import.' };
  if (target.data.mode === 'append' && !target.data.playlistId) {
    return { ok: false, error: 'Choose a playlist to append to.' };
  }
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const gated = await youtubeImportGate(session.profile.id);
  if (gated) return gated;

  try {
    ensureYouTubeQuotaTracking();
    const snapshot = await youtubeAdapter.fetchPlaylist(parsed.data.input, {
      maxVideos: maxItemsForType(parsed.data.playlistType),
    });
    const refs = snapshot.videos.map((video) => ({
      platform: 'youtube' as const,
      platformVideoId: video.videoId,
      sourceTitle: video.title,
    }));
    const resolved = parsed.data.playlistType === 'music'
      ? await resolveMusicRefs(refs)
      : await resolveStreamRefs(refs);
    if (resolved.itemIds.length === 0) {
      return { ok: false, error: 'No matching songs or pages were found.' };
    }
    const result = await importResolvedPlaylist(session.profile.id, {
      playlistType: parsed.data.playlistType,
      name: snapshot.title ?? 'YouTube playlist',
      description: `Imported from YouTube playlist ${snapshot.playlistId}`,
      repeatMode: 'all',
      shuffleEnabled: false,
      importSource: 'youtube',
      target: target.data,
      itemIds: resolved.itemIds,
    });
    // A cap rejection is a real, actionable answer — return it verbatim instead
    // of letting it reach the catch below, where youtubeImportError has no
    // branch for it and would claim the YouTube playlist could not be imported.
    if (!result.ok) return result;
    revalidatePublicPath('/music');
    revalidatePath('/playlist');
    return {
      ok: true,
      data: {
        ...result.data,
        skipped: result.data.skipped + resolved.skipped,
      },
    };
  } catch (err) {
    return { ok: false, error: youtubeImportError(err) };
  }
}
function shareUrlForToken(token: string): string {
  return siteUrl(`/playlist/shared/${token}`);
}

async function generateShareToken(): Promise<string> {
  const db = getDb();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = randomBytes(18).toString('base64url');
    const existing = await db
      .select({ id: userPlaylist.id })
      .from(userPlaylist)
      .where(eq(userPlaylist.shareToken, token))
      .limit(1);
    if (!existing[0]) return token;
  }
  throw new Error('Failed to generate share token.');
}

async function readSharedMusicPlaylist(token: string): Promise<SharedMusicPlaylist | null> {
  const db = getDb();
  const playlistRows = await db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      description: userPlaylist.description,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
      ownerUsername: userProfile.username,
      ownerDisplayName: userProfile.displayName,
      ownerAvatarUrl: userProfile.avatarUrl,
    })
    .from(userPlaylist)
    .innerJoin(userProfile, eq(userProfile.id, userPlaylist.userId))
    .where(and(
      eq(userPlaylist.shareToken, token),
      eq(userPlaylist.visibility, 'unlisted'),
      eq(userPlaylist.playlistType, 'music'),
    ))
    .limit(1);
  const playlist = playlistRows[0];
  if (!playlist) return null;

  const itemRows = await db
    .select({
      addedAt: userPlaylistItem.addedAt,
      id: performance.id,
      platform: performance.platform,
      platformVideoId: performance.platformVideoId,
      canonicalTitle: song.canonicalTitle,
      titleRaw: performance.titleRaw,
      thumbnailUrl: performance.thumbnailUrl,
      durationSeconds: performance.durationSeconds,
      channelId: channel.id,
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
      channelAccentColor: channel.accentColor,
      channelCountry: channel.country,
    })
    .from(userPlaylistItem)
    .innerJoin(performance, eq(performance.id, userPlaylistItem.performanceId))
    .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
    .leftJoin(song, eq(song.id, performance.songId))
    .where(
      and(
        eq(userPlaylistItem.playlistId, playlist.id),
        eq(performance.reviewStatus, 'approved'),
        eq(performance.isActive, true),
        visibleChannel,
      ),
    )
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));

  return {
    token,
    name: playlist.name,
    description: playlist.description,
    repeatMode: playlist.repeatMode,
    shuffleEnabled: playlist.shuffleEnabled,
    owner: {
      username: playlist.ownerUsername,
      displayName: playlist.ownerDisplayName,
      avatarUrl: playlist.ownerAvatarUrl,
    },
    items: itemRows.map<MusicPlaylistTrack>((item) => ({
      id: item.id,
      platform: item.platform,
      platformVideoId: item.platformVideoId,
      title: item.canonicalTitle ?? item.titleRaw,
      thumbnailUrl: item.thumbnailUrl,
      durationSeconds: item.durationSeconds,
      isFavoriteChannel: false,
      channel: {
        id: item.channelId,
        slug: item.channelSlug,
        displayName: item.channelDisplayName,
        avatarUrl: item.channelAvatarUrl,
        accentColor: item.channelAccentColor,
        country: item.channelCountry,
      },
      addedAt: item.addedAt.toISOString(),
    })),
  };
}

type ExternalPlaylistRef = {
  platform: Platform;
  platformVideoId: string;
  sourceTitle: string | null;
};

type ResolvedRefSet = {
  itemIds: string[];
  skipped: number;
  preview: YouTubePlaylistImportPreview['items'];
};

async function resolveMusicRefs(refs: ExternalPlaylistRef[]): Promise<ResolvedRefSet> {
  const limited = refs.slice(0, MAX_MUSIC_PLAYLIST_ITEMS);
  const videoIds = Array.from(new Set(limited.map((item) => item.platformVideoId)));
  if (videoIds.length === 0) return { itemIds: [], skipped: 0, preview: [] };

  const rows = await getDb()
    .select({
      id: performance.id,
      platform: performance.platform,
      platformVideoId: performance.platformVideoId,
      canonicalTitle: song.canonicalTitle,
      titleRaw: performance.titleRaw,
      thumbnailUrl: performance.thumbnailUrl,
      channelDisplayName: channel.displayName,
    })
    .from(performance)
    .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
    .leftJoin(song, eq(song.id, performance.songId))
    .where(and(
      inArray(performance.platformVideoId, videoIds),
      eq(performance.reviewStatus, 'approved'),
      eq(performance.isActive, true),
      visibleChannel,
    ));

  const byRef = new Map(rows.map((row) => [`${row.platform}:${row.platformVideoId}`, row]));
  const seen = new Set<string>();
  const itemIds: string[] = [];
  const preview: YouTubePlaylistImportPreview['items'] = [];
  for (const ref of limited) {
    const row = byRef.get(`${ref.platform}:${ref.platformVideoId}`);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    itemIds.push(row.id);
    preview.push({
      platformVideoId: row.platformVideoId,
      sourceTitle: ref.sourceTitle,
      matchedTitle: row.canonicalTitle ?? row.titleRaw,
      channelDisplayName: row.channelDisplayName,
      thumbnailUrl: row.thumbnailUrl,
    });
  }
  return { itemIds, skipped: limited.length - itemIds.length, preview };
}

async function resolveStreamRefs(refs: ExternalPlaylistRef[]): Promise<ResolvedRefSet> {
  const limited = refs.slice(0, MAX_STREAM_PLAYLIST_ITEMS);
  const videoIds = Array.from(new Set(limited.map((item) => item.platformVideoId)));
  if (videoIds.length === 0) return { itemIds: [], skipped: 0, preview: [] };

  const rows = await getDb()
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      channelDisplayName: channel.displayName,
    })
    .from(stream)
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(
      inArray(stream.platformVideoId, videoIds),
      visibleStream,
    ));

  const byRef = new Map(rows.map((row) => [`${row.platform}:${row.platformVideoId}`, row]));
  const seen = new Set<string>();
  const itemIds: string[] = [];
  const preview: YouTubePlaylistImportPreview['items'] = [];
  for (const ref of limited) {
    const row = byRef.get(`${ref.platform}:${ref.platformVideoId}`);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    itemIds.push(row.id);
    preview.push({
      platformVideoId: row.platformVideoId,
      sourceTitle: ref.sourceTitle,
      matchedTitle: row.title,
      channelDisplayName: row.channelDisplayName,
      thumbnailUrl: row.thumbnailUrl,
    });
  }
  return { itemIds, skipped: limited.length - itemIds.length, preview };
}
/**
 * Rate-limit gate shared by the two actions that call the YouTube Data API on
 * a signed-in user's behalf. Returns the failure to hand straight back to the
 * caller, or null when the call is allowed.
 *
 * Why these two actions need a gate when the rest of this file doesn't: every
 * fetchPlaylist costs ~5 units (1 playlists.list + up to 4 playlistItems.list
 * pages for a 200-video music playlist) drawn from the SAME daily project
 * quota the worker polls with, and the web side only *records* spend — nothing
 * here reads a ceiling. Ungated, one self-service OAuth account looping the
 * preview action drains the daily allowance in well under an hour; the worker's
 * getQuotaSnapshot then crosses 95% and returns mode 'stop'
 * (apps/worker/src/lib/quota.ts), so live status, viewer counts and new-stream
 * discovery freeze for every visitor until UTC midnight.
 *
 * Both actions draw on one bucket, so the normal preview→confirm pair costs two
 * tickets: 20/hour is ten full imports an hour, far beyond human behaviour and
 * far below the volume needed to threaten the worker's reserve.
 *
 * The two halves cover different threats and neither subsumes the other. The
 * rate limit is per-profile but in-memory and per-process, so on Vercel an
 * attacker spread across serverless instances still gets a multiple of the
 * budget; hasYouTubeQuotaHeadroom is a global read of what has *actually* been
 * spent today, so it holds regardless of how many instances did the spending.
 * Conversely the headroom read only fires once the damage is partly done,
 * which is what the per-profile bucket prevents. Order matters: the ticket is
 * consumed first so a caller who is already over their own budget is rejected
 * without a DB round-trip.
 */
async function youtubeImportGate(userId: string): Promise<{ ok: false; error: string } | null> {
  const gate = consume(`ytimport:${userId}`, YOUTUBE_IMPORT_LIMIT_PER_WINDOW, YOUTUBE_IMPORT_WINDOW_MS);
  if (!gate.allowed) return { ok: false, error: '操作太頻繁，請稍後再試。' };
  // Same string youtubeImportError uses for PlatformError 'quota_exceeded', so
  // hitting our own reserve and hitting Google's ceiling read identically to
  // the user — both mean "try again tomorrow".
  if (!(await hasYouTubeQuotaHeadroom())) {
    return { ok: false, error: 'YouTube quota is exhausted for today.' };
  }
  return null;
}

function youtubeImportError(err: unknown): string {
  if (err instanceof PlatformError) {
    if (err.code === 'not_found') return 'YouTube playlist was not found.';
    if (err.code === 'unauthorized') return 'This YouTube playlist is private or unavailable.';
    if (err.code === 'quota_exceeded') return 'YouTube quota is exhausted for today.';
    if (err.code === 'rate_limited') return 'YouTube is rate limiting imports. Try again later.';
  }
  if (err instanceof Error && err.message.includes('YOUTUBE_API')) {
    return 'YouTube API key is not configured.';
  }
  return 'Could not import this YouTube playlist.';
}
