'use server';

import { revalidatePath } from 'next/cache';
import { getPlaylistContentStore } from '@/lib/playlists/content-store';
import { getSession } from '@/lib/auth/session';
import type { PlaylistImportResult } from '@/lib/playlists/types';
import type { ActionResult } from '../kernel';
import { importResolvedPlaylist, UuidSchema } from './shared';

/**
 * Save a streamer-curated YouTube playlist (channel_playlist) into the
 * user's stream playlists by copying every item that maps to an ingested
 * Tsubaki stream row. Items without a matched streamId are dropped because
 * they can't be played inside the app — call sites surface the matched/total
 * counts beforehand so the user knows what they're getting.
 *
 * Mode is always "new" for V1; we make a fresh user_playlist row each time
 * (with a unique-suffixed name on collision via importResolvedPlaylist).
 * Appending into an existing playlist can be layered on later without
 * changing this signature — add an optional target arg and forward it.
 */
export async function saveChannelPlaylistAction(
  channelPlaylistId: string,
): Promise<ActionResult<PlaylistImportResult>> {
  const parsed = UuidSchema.safeParse(channelPlaylistId);
  if (!parsed.success) return { ok: false, error: 'Invalid playlist.' };

  const session = await getSession();
  if (!session?.profile) return { ok: false, error: 'Not signed in.' };


  const meta = await getPlaylistContentStore().channelMeta(parsed.data);
  if (!meta[0] || meta[0].isHidden) {
    return { ok: false, error: 'Playlist is not available.' };
  }

  // Pull items in playlist order, but only the ones whose streamId still
  // points at a visible+approved stream row. A streamId set during refresh
  // could later have been hidden or its channel deactivated — those rows
  // would be unplayable in the user's saved playlist, so skip them here.
  const matched = await getPlaylistContentStore().channelItems(parsed.data);

  if (matched.length === 0) {
    return { ok: false, error: 'No matching streams to save.' };
  }

  const result = await importResolvedPlaylist(session.profile.id, {
    playlistType: 'stream',
    name: meta[0].title,
    description: null,
    repeatMode: 'all',
    shuffleEnabled: false,
    importSource: 'youtube',
    target: { mode: 'new' },
    itemIds: matched.map((m) => m.streamId),
  });
  if (!result.ok) return result;

  revalidatePath('/playlist');
  return result;
}
