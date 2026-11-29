'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { z } from 'zod';
import type { UserPlaylistRepeatMode } from '@tsukimi/db';
import { getPlaylistContentStore } from '@/lib/playlists/content-store';
import { getSession } from '@/lib/auth/session';
import { getRequestLocale } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import type { MusicPlaylist, MusicPlaylistTrack } from '@/lib/playlists/types';
import type { ActionResult } from '../kernel';
import {
  ensureDefaultPlaylist,
  createBoundedPlaylist,
  addBoundedPlaylistItem,
  getOwnedPlaylist,
  PlaylistNameSchema,
  RepeatModeSchema,
  updateItemOrder,
  UuidSchema,
} from './shared';

type MusicPlaylistSnapshot = { userId: string; playlists: MusicPlaylist[] };

export async function listMusicPlaylistsAction(): Promise<ActionResult<MusicPlaylistSnapshot>> {
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const locale = await getRequestLocale(session);
  if (!await ensureDefaultPlaylist(session.profile.id, 'music', translate(locale, 'music.defaultPlaylistName'))) return { ok: false, error: 'Playlist is busy. Try again shortly.' };
  return {
    ok: true,
    data: {
      userId: session.profile.id,
      playlists: await listMusicPlaylistsForUser(session.profile.id),
    },
  };
}

export async function createMusicPlaylistAction(name: string): Promise<ActionResult<string>> {
  const parsed = PlaylistNameSchema.safeParse(name);
  if (!parsed.success) return { ok: false, error: 'Invalid playlist name.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const result = await createBoundedPlaylist(session.profile.id, 'music', parsed.data);
  if (!result.ok) return result;
  const id = result.data;
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: id };
}

export async function renameMusicPlaylistAction(playlistId: string, name: string): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, name: PlaylistNameSchema }).safeParse({ playlistId, name });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  await getPlaylistContentStore().renameMusic(session.profile.id, parsed.data.playlistId, parsed.data.name, new Date());
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function deleteMusicPlaylistAction(playlistId: string): Promise<ActionResult<null>> {
  const parsed = UuidSchema.safeParse(playlistId);
  if (!parsed.success) return { ok: false, error: 'Invalid playlist.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };

  const remaining = await getPlaylistContentStore().remainingMusic(session.profile.id);
  if (remaining.length <= 1) return { ok: false, error: 'Keep at least one music playlist.' };
  await getPlaylistContentStore().deleteMusic(session.profile.id, parsed.data);
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function updateMusicPlaylistSettingsAction(
  playlistId: string,
  input: { repeatMode?: UserPlaylistRepeatMode; shuffleEnabled?: boolean },
): Promise<ActionResult<null>> {
  const parsed = z.object({
    playlistId: UuidSchema,
    repeatMode: RepeatModeSchema.optional(),
    shuffleEnabled: z.boolean().optional(),
  }).safeParse({ playlistId, ...input });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist settings.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  await getPlaylistContentStore().musicSettings(session.profile.id, parsed.data.playlistId, parsed.data.repeatMode, parsed.data.shuffleEnabled, new Date());
  revalidatePublicPath('/music');
  return { ok: true, data: null };
}

export async function addMusicToPlaylistAction(playlistId: string, performanceId: string): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, performanceId: UuidSchema }).safeParse({ playlistId, performanceId });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist item.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };

  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'music');
  if (!playlist) return { ok: false, error: 'Playlist not found.' };
  const track = await getPlaylistContentStore().availablePerformance(parsed.data.performanceId);
  if (!track[0]) return { ok: false, error: 'Track is no longer available.' };
  const added = await addBoundedPlaylistItem(session.profile.id, playlist.id, 'music', parsed.data.performanceId);
  if (!added.ok) return added;
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function removeMusicFromPlaylistAction(playlistId: string, performanceId: string): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, performanceId: UuidSchema }).safeParse({ playlistId, performanceId });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist item.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'music');
  if (!playlist) return { ok: true, data: null };
  await getPlaylistContentStore().removeMusicItem(playlist.id, parsed.data.performanceId);
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function reorderMusicPlaylistAction(playlistId: string, orderedPerformanceIds: string[]): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, orderedPerformanceIds: z.array(UuidSchema) }).safeParse({ playlistId, orderedPerformanceIds });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist order.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'music');
  if (!playlist || parsed.data.orderedPerformanceIds.length === 0) return { ok: true, data: null };
  await updateItemOrder(playlist.id, 'performance_id', parsed.data.orderedPerformanceIds);
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

async function listMusicPlaylistsForUser(userId: string): Promise<MusicPlaylist[]> {

  const playlistRows = await getPlaylistContentStore().musicLists(userId);

  if (playlistRows.length === 0) return [];
  const playlistIds = playlistRows.map((playlist) => playlist.id);
  const itemRows = await getPlaylistContentStore().musicItems(playlistIds);

  return playlistRows.map((playlist) => ({
    id: playlist.id,
    name: playlist.name,
    description: playlist.description,
    visibility: playlist.visibility,
    shareToken: playlist.shareToken,
    publishedAt: playlist.publishedAt?.toISOString() ?? null,
    importSource: playlist.importSource,
    repeatMode: playlist.repeatMode,
    shuffleEnabled: playlist.shuffleEnabled,
    createdAt: playlist.createdAt.toISOString(),
    updatedAt: playlist.updatedAt.toISOString(),
    items: itemRows
      .filter((item) => item.playlistId === playlist.id)
      .map<MusicPlaylistTrack>((item) => ({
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
  }));
}
