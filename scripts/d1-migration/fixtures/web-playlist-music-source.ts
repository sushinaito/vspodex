'use server';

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
  userPlaylist,
  userPlaylistItem,
  type UserPlaylistRepeatMode,
} from '@tsukimi/db';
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
  await getDb()
    .update(userPlaylist)
    .set({ name: parsed.data.name, updatedAt: new Date() })
    .where(and(eq(userPlaylist.id, parsed.data.playlistId), eq(userPlaylist.userId, session.profile.id), eq(userPlaylist.playlistType, 'music')));
  revalidatePublicPath('/music');
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function deleteMusicPlaylistAction(playlistId: string): Promise<ActionResult<null>> {
  const parsed = UuidSchema.safeParse(playlistId);
  if (!parsed.success) return { ok: false, error: 'Invalid playlist.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const db = getDb();
  const remaining = await db
    .select({ id: userPlaylist.id })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, session.profile.id), eq(userPlaylist.playlistType, 'music')))
    .limit(2);
  if (remaining.length <= 1) return { ok: false, error: 'Keep at least one music playlist.' };
  await db
    .delete(userPlaylist)
    .where(and(eq(userPlaylist.id, parsed.data), eq(userPlaylist.userId, session.profile.id), eq(userPlaylist.playlistType, 'music')));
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
  await getDb()
    .update(userPlaylist)
    .set({
      repeatMode: parsed.data.repeatMode,
      shuffleEnabled: parsed.data.shuffleEnabled,
      updatedAt: new Date(),
    })
    .where(and(eq(userPlaylist.id, parsed.data.playlistId), eq(userPlaylist.userId, session.profile.id), eq(userPlaylist.playlistType, 'music')));
  revalidatePublicPath('/music');
  return { ok: true, data: null };
}

export async function addMusicToPlaylistAction(playlistId: string, performanceId: string): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, performanceId: UuidSchema }).safeParse({ playlistId, performanceId });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist item.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const db = getDb();
  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'music');
  if (!playlist) return { ok: false, error: 'Playlist not found.' };
  const track = await db
    .select({ id: performance.id })
    .from(performance)
    .where(and(eq(performance.id, parsed.data.performanceId), eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true)))
    .limit(1);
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
  await getDb()
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlist.id), eq(userPlaylistItem.performanceId, parsed.data.performanceId)));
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
  const db = getDb();
  const playlistRows = await db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      description: userPlaylist.description,
      visibility: userPlaylist.visibility,
      shareToken: userPlaylist.shareToken,
      publishedAt: userPlaylist.publishedAt,
      importSource: userPlaylist.importSource,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
      createdAt: userPlaylist.createdAt,
      updatedAt: userPlaylist.updatedAt,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, 'music')))
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt));

  if (playlistRows.length === 0) return [];
  const playlistIds = playlistRows.map((playlist) => playlist.id);
  const itemRows = await db
    .select({
      playlistId: userPlaylistItem.playlistId,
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
        inArray(userPlaylistItem.playlistId, playlistIds),
        eq(performance.reviewStatus, 'approved'),
        eq(performance.isActive, true),
        // is_active ONLY — deliberately NOT the `visibleChannel` pair. This is
        // the owner's own view of their own playlists (listMusicPlaylistsAction
        // passes session.profile.id), not a public surface. Adding the
        // review_status gate would silently drop tracks whose channel an admin
        // parked at `pending` during a licence recheck, leaving the rendered
        // list shorter than the stored user_playlist_item rows — which the BGM
        // player's index/repeat walk then treats as the whole playlist. The
        // public read paths (readSharedMusicPlaylist, the export route) do
        // apply the full gate.
        eq(channel.isActive, true),
      ),
    )
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));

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
