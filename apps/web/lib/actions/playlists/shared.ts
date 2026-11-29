import {getPlaylistAllocationStore} from '@/lib/playlists/allocation-store';
import type {PlaylistAllocationStore} from '@/lib/playlists/allocation-store';

export {
  PlaylistNameSchema, PlaylistDescriptionSchema, UuidSchema, RepeatModeSchema,
  PlaylistVisibilitySchema, PlaylistTypeSchema, ShareTokenSchema,
  MAX_MUSIC_PLAYLIST_ITEMS, MAX_STREAM_PLAYLIST_ITEMS, MAX_PLAYLISTS_PER_TYPE,
  MAX_MUSIC_PLAYLISTS_PER_USER, maxItemsForType,
} from './postgres-store';

// Callers keep authentication, visibility, provider admission and invalidation.
// This boundary selects complete atomic operations, not a transaction emulator.
export function createBoundedPlaylist(...args:Parameters<PlaylistAllocationStore['createBoundedPlaylist']>) {
  return getPlaylistAllocationStore().createBoundedPlaylist(...args);
}
export function addBoundedPlaylistItem(...args:Parameters<PlaylistAllocationStore['addBoundedPlaylistItem']>) {
  return getPlaylistAllocationStore().addBoundedPlaylistItem(...args);
}
export function ensureDefaultPlaylist(...args:Parameters<PlaylistAllocationStore['ensureDefaultPlaylist']>) {
  return getPlaylistAllocationStore().ensureDefaultPlaylist(...args);
}
export function findFirstPlaylist(...args:Parameters<PlaylistAllocationStore['findFirstPlaylist']>) {
  return getPlaylistAllocationStore().findFirstPlaylist(...args);
}
export function findPlaylistIdByName(...args:Parameters<PlaylistAllocationStore['findPlaylistIdByName']>) {
  return getPlaylistAllocationStore().findPlaylistIdByName(...args);
}
export function getOwnedPlaylist(...args:Parameters<PlaylistAllocationStore['getOwnedPlaylist']>) {
  return getPlaylistAllocationStore().getOwnedPlaylist(...args);
}
export function nextItemOrder(...args:Parameters<PlaylistAllocationStore['nextItemOrder']>) {
  return getPlaylistAllocationStore().nextItemOrder(...args);
}
export function updateItemOrder(...args:Parameters<PlaylistAllocationStore['updateItemOrder']>) {
  return getPlaylistAllocationStore().updateItemOrder(...args);
}
export function importResolvedPlaylist(...args:Parameters<PlaylistAllocationStore['importResolvedPlaylist']>) {
  return getPlaylistAllocationStore().importResolvedPlaylist(...args);
}
