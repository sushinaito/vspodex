// NO 'use server' here, deliberately: Turbopack rejects `export { … } from`
// re-exports inside a "use server" file ("Only async functions are allowed
// to be exported in a 'use server' file" — it cannot statically prove a
// re-exported binding is async). The submodules below each carry the
// directive themselves, which is what makes their exports server actions;
// this barrel only forwards those references for the legacy import path.

export {
  listStreamPlaylistAction,
  addStreamToPlaylistAction,
  listAllStreamPlaylistsAction,
  addStreamToPlaylistByIdAction,
  removeStreamFromPlaylistByIdAction,
  createStreamPlaylistAction,
  removeStreamFromPlaylistAction,
  clearStreamPlaylistAction,
  reorderStreamPlaylistAction,
} from './playlists/stream';

export {
  listMusicPlaylistsAction,
  createMusicPlaylistAction,
  renameMusicPlaylistAction,
  deleteMusicPlaylistAction,
  updateMusicPlaylistSettingsAction,
  addMusicToPlaylistAction,
  removeMusicFromPlaylistAction,
  reorderMusicPlaylistAction,
} from './playlists/music';

export {
  updateMusicPlaylistSharingAction,
  getSharedMusicPlaylistAction,
  importSharedMusicPlaylistAction,
  importPlaylistJsonAction,
  previewYouTubePlaylistImportAction,
  confirmYouTubePlaylistImportAction,
} from './playlists/import';

export { saveChannelPlaylistAction } from './playlists/channel';
