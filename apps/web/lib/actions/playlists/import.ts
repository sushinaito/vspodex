'use server';

import { randomBytes } from 'node:crypto';
import { siteUrl } from '@/lib/site-meta';
import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import type { Platform, UserPlaylistType, UserPlaylistVisibility } from '@tsukimi/db';
import { getPlaylistContentStore } from '@/lib/playlists/content-store';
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
import { actionError } from '@/lib/action-error';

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
  if (!parsed.success) return { ok: false, error: actionError('actionError.invalidSharingSettings') };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: actionError('profile.error.notSignedIn') };

  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'music');
  if (!playlist) return { ok: false, error: actionError('actionError.playlistNotFound') };

  const now = new Date();
  const shareToken = parsed.data.visibility === 'unlisted'
    ? playlist.shareToken ?? await generateShareToken()
    : null;

  const rows = await getPlaylistContentStore().sharing(session.profile.id, parsed.data.playlistId, parsed.data.description ?? null, parsed.data.visibility, shareToken, parsed.data.visibility === 'unlisted' ? now : null, now);

  const row = rows[0];
  if (!row) return { ok: false, error: actionError('actionError.playlistNotFound') };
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
  if (!parsed.success) return { ok: false, error: actionError('actionError.invalidShareLink') };
  const shared = await readSharedMusicPlaylist(parsed.data);
  if (!shared) return { ok: false, error: actionError('actionError.playlistUnavailable') };
  return { ok: true, data: shared };
}

export async function importSharedMusicPlaylistAction(token: string): Promise<ActionResult<PlaylistImportResult>> {
  const parsed = ShareTokenSchema.safeParse(token);
  if (!parsed.success) return { ok: false, error: actionError('actionError.invalidShareLink') };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: actionError('profile.error.notSignedIn') };
  const shared = await readSharedMusicPlaylist(parsed.data);
  if (!shared) return { ok: false, error: actionError('actionError.playlistUnavailable') };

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
    return { ok: false, error: actionError('actionError.playlistFileTooLarge') };
  }
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: actionError('profile.error.notSignedIn') };

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: actionError('actionError.invalidPlaylistFile') };
  }
  const parsed = PlaylistExportSchema.safeParse(parsedJson);
  const target = PlaylistImportTargetSchema.safeParse(targetInput);
  if (!parsed.success || !target.success) return { ok: false, error: actionError('actionError.invalidPlaylistFile') };
  if (target.data.mode === 'append' && !target.data.playlistId) {
    return { ok: false, error: actionError('actionError.chooseAppendTarget') };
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
    return { ok: false, error: actionError('actionError.noMatchingItems') };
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
  if (!parsed.success) return { ok: false, error: actionError('actionError.invalidYouTubePlaylistUrl') };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: actionError('profile.error.notSignedIn') };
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
  if (!parsed.success || !target.success) return { ok: false, error: actionError('actionError.invalidYouTubePlaylistUrl') };
  if (target.data.mode === 'append' && !target.data.playlistId) {
    return { ok: false, error: actionError('actionError.chooseAppendTarget') };
  }
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: actionError('profile.error.notSignedIn') };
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
      return { ok: false, error: actionError('actionError.noMatchingItems') };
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

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = randomBytes(18).toString('base64url');
    const existing = await getPlaylistContentStore().tokenExists(token);
    if (!existing[0]) return token;
  }
  throw new Error('Failed to generate share token.');
}

async function readSharedMusicPlaylist(token: string): Promise<SharedMusicPlaylist | null> {

  const shared = await getPlaylistContentStore().sharedPlaylist(token);
  if (!shared) return null;
  const { playlist, items } = shared;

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
    items: items.map<MusicPlaylistTrack>((item) => ({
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

  const rows = await getPlaylistContentStore().matchingMusic(videoIds);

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

  const rows = await getPlaylistContentStore().matchingStreams(videoIds);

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
  if (!gate.allowed) return { ok: false, error: actionError('actionError.rateLimited') };
  // Same string youtubeImportError uses for PlatformError 'quota_exceeded', so
  // hitting our own reserve and hitting Google's ceiling read identically to
  // the user — both mean "try again tomorrow".
  if (!(await hasYouTubeQuotaHeadroom())) {
    return { ok: false, error: actionError('actionError.youtubeQuotaExhausted') };
  }
  return null;
}

function youtubeImportError(err: unknown): string {
  if (err instanceof PlatformError) {
    if (err.code === 'not_found') return actionError('actionError.youtubePlaylistNotFound');
    if (err.code === 'unauthorized') return actionError('actionError.youtubePlaylistPrivate');
    if (err.code === 'quota_exceeded') return actionError('actionError.youtubeQuotaExhausted');
    if (err.code === 'rate_limited') return actionError('actionError.youtubeRateLimited');
  }
  if (err instanceof Error && err.message.includes('YOUTUBE_API')) {
    return actionError('actionError.youtubeImportUnavailable');
  }
  return actionError('actionError.youtubeImportFailed');
}
