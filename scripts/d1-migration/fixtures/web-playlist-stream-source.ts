'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { and, asc, channel, eq, getDb, inArray, stream, userPlaylist, userPlaylistItem } from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
import { getRequestLocale } from '@/lib/i18n-server';
import { translate } from '@/lib/i18n';
import type { PlaylistStream, StreamPlaylistSummary } from '@/lib/playlists/types';
import type { ActionResult } from '../kernel';
import {
  ensureDefaultPlaylist,
  findFirstPlaylist,
  createBoundedPlaylist,
  addBoundedPlaylistItem,
  getOwnedPlaylist,
  MAX_STREAM_PLAYLIST_ITEMS,
  PlaylistNameSchema,
  updateItemOrder,
  UuidSchema,
} from './shared';

type StreamPlaylistSnapshot = { userId: string; playlists: StreamPlaylistSummary[] };

async function defaultStreamPlaylistName(session: Awaited<ReturnType<typeof getSession>>): Promise<string> {
  if (!session) return 'Play later';
  const locale = await getRequestLocale(session);
  return translate(locale, 'stream.defaultPlaylistName');
}

export async function listStreamPlaylistAction(playlistId?: string): Promise<ActionResult<PlaylistStream[]>> {
  if (playlistId !== undefined && !UuidSchema.safeParse(playlistId).success) return { ok: false, error: 'Invalid playlist.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const db = getDb();
  const playlist = playlistId === undefined
    ? await ensureDefaultPlaylist(session.profile.id, 'stream', await defaultStreamPlaylistName(session))
    : await getOwnedPlaylist(session.profile.id, playlistId, 'stream');
  if (!playlist) return { ok: false, error: 'Playlist not found.' };
  const rows = await db
    .select({
      id: stream.id,
      platform: stream.platform,
      platformVideoId: stream.platformVideoId,
      title: stream.title,
      thumbnailUrl: stream.thumbnailUrl,
      channelId: channel.id,
      channelSlug: channel.slug,
      channelDisplayName: channel.displayName,
      channelAvatarUrl: channel.avatarUrl,
      addedAt: userPlaylistItem.addedAt,
    })
    .from(userPlaylistItem)
    .innerJoin(stream, eq(stream.id, userPlaylistItem.streamId))
    .innerJoin(channel, eq(channel.id, stream.channelId))
    .where(and(eq(userPlaylistItem.playlistId, playlist.id), eq(stream.isHidden, false)))
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt))
    .limit(MAX_STREAM_PLAYLIST_ITEMS);

  return {
    ok: true,
    data: rows.map((row) => ({
      id: row.id,
      platform: row.platform,
      platformVideoId: row.platformVideoId,
      title: row.title,
      thumbnailUrl: row.thumbnailUrl,
      channel: {
        id: row.channelId,
        slug: row.channelSlug,
        displayName: row.channelDisplayName,
        avatarUrl: row.channelAvatarUrl,
      },
      addedAt: row.addedAt.toISOString(),
    })),
  };
}

export async function addStreamToPlaylistAction(streamId: string): Promise<ActionResult<null>> {
  const parsed = UuidSchema.safeParse(streamId);
  if (!parsed.success) return { ok: false, error: 'Invalid stream.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const db = getDb();
  const target = await db
    .select({ id: stream.id })
    .from(stream)
    .where(and(eq(stream.id, parsed.data), eq(stream.isHidden, false)))
    .limit(1);
  if (!target[0]) return { ok: false, error: 'Stream is no longer available.' };

  const playlist = await ensureDefaultPlaylist(session.profile.id, 'stream', await defaultStreamPlaylistName(session));
  if (!playlist) return { ok: false, error: 'Playlist is busy. Try again shortly.' };
  const added = await addBoundedPlaylistItem(session.profile.id, playlist.id, 'stream', parsed.data);
  if (!added.ok) return added;
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function listAllStreamPlaylistsAction(): Promise<ActionResult<StreamPlaylistSnapshot>> {
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  if (!await ensureDefaultPlaylist(session.profile.id, 'stream', await defaultStreamPlaylistName(session))) return { ok: false, error: 'Playlist is busy. Try again shortly.' };
  const db = getDb();
  const playlistRows = await db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      displayOrder: userPlaylist.displayOrder,
      createdAt: userPlaylist.createdAt,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, session.profile.id), eq(userPlaylist.playlistType, 'stream')))
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt));

  if (playlistRows.length === 0) {
    return { ok: true, data: { userId: session.profile.id, playlists: [] } };
  }

  const itemRows = await db
    .select({ playlistId: userPlaylistItem.playlistId, streamId: userPlaylistItem.streamId })
    .from(userPlaylistItem)
    .where(inArray(userPlaylistItem.playlistId, playlistRows.map((p) => p.id)))
    .orderBy(asc(userPlaylistItem.displayOrder), asc(userPlaylistItem.addedAt));

  const byPlaylist = new Map<string, string[]>();
  for (const row of itemRows) {
    if (!row.streamId) continue;
    const list = byPlaylist.get(row.playlistId) ?? [];
    list.push(row.streamId);
    byPlaylist.set(row.playlistId, list);
  }

  return {
    ok: true,
    data: {
      userId: session.profile.id,
      playlists: playlistRows.map((row, idx) => ({
        id: row.id,
        name: row.name,
        isDefault: idx === 0,
        streamIds: byPlaylist.get(row.id) ?? [],
      })),
    },
  };
}

export async function addStreamToPlaylistByIdAction(
  playlistId: string,
  streamId: string,
): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, streamId: UuidSchema }).safeParse({ playlistId, streamId });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist item.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const db = getDb();
  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'stream');
  if (!playlist) return { ok: false, error: 'Playlist not found.' };
  const target = await db
    .select({ id: stream.id })
    .from(stream)
    .where(and(eq(stream.id, parsed.data.streamId), eq(stream.isHidden, false)))
    .limit(1);
  if (!target[0]) return { ok: false, error: 'Stream is no longer available.' };
  const added = await addBoundedPlaylistItem(session.profile.id, playlist.id, 'stream', parsed.data.streamId);
  if (!added.ok) return added;
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function removeStreamFromPlaylistByIdAction(
  playlistId: string,
  streamId: string,
): Promise<ActionResult<null>> {
  const parsed = z.object({ playlistId: UuidSchema, streamId: UuidSchema }).safeParse({ playlistId, streamId });
  if (!parsed.success) return { ok: false, error: 'Invalid playlist item.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const playlist = await getOwnedPlaylist(session.profile.id, parsed.data.playlistId, 'stream');
  if (!playlist) return { ok: true, data: null };
  await getDb()
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlist.id), eq(userPlaylistItem.streamId, parsed.data.streamId)));
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function createStreamPlaylistAction(name: string): Promise<ActionResult<string>> {
  const parsed = PlaylistNameSchema.safeParse(name);
  if (!parsed.success) return { ok: false, error: 'Invalid playlist name.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  // Ensure default exists so the new one slots after Play Later.
  if (!await ensureDefaultPlaylist(session.profile.id, 'stream', await defaultStreamPlaylistName(session))) return { ok: false, error: 'Playlist is busy. Try again shortly.' };
  const result = await createBoundedPlaylist(session.profile.id, 'stream', parsed.data);
  if (!result.ok) return result;
  const id = result.data;
  revalidatePath('/playlist');
  return { ok: true, data: id };
}

export async function removeStreamFromPlaylistAction(streamId: string): Promise<ActionResult<null>> {
  const parsed = UuidSchema.safeParse(streamId);
  if (!parsed.success) return { ok: false, error: 'Invalid stream.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const playlist = await findFirstPlaylist(session.profile.id, 'stream');
  if (!playlist) return { ok: true, data: null };
  const db = getDb();
  await db
    .delete(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlist.id), eq(userPlaylistItem.streamId, parsed.data)));
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function clearStreamPlaylistAction(playlistId?: string): Promise<ActionResult<null>> {
  if (playlistId !== undefined && !UuidSchema.safeParse(playlistId).success) return { ok: false, error: 'Invalid playlist.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const playlist = playlistId === undefined
    ? await findFirstPlaylist(session.profile.id, 'stream')
    : await getOwnedPlaylist(session.profile.id, playlistId, 'stream');
  if (!playlist) return { ok: true, data: null };
  await getDb().delete(userPlaylistItem).where(eq(userPlaylistItem.playlistId, playlist.id));
  revalidatePath('/playlist');
  return { ok: true, data: null };
}

export async function reorderStreamPlaylistAction(orderedStreamIds: string[], playlistId?: string): Promise<ActionResult<null>> {
  const parsed = z.array(UuidSchema).max(MAX_STREAM_PLAYLIST_ITEMS).safeParse(orderedStreamIds);
  if (!parsed.success) return { ok: false, error: 'Invalid playlist order.' };
  if (playlistId !== undefined && !UuidSchema.safeParse(playlistId).success) return { ok: false, error: 'Invalid playlist.' };
  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };
  const playlist = playlistId === undefined
    ? await findFirstPlaylist(session.profile.id, 'stream')
    : await getOwnedPlaylist(session.profile.id, playlistId, 'stream');
  if (!playlist || parsed.data.length === 0) return { ok: true, data: null };
  await updateItemOrder(playlist.id, 'stream_id', parsed.data);
  revalidatePath('/playlist');
  return { ok: true, data: null };
}
