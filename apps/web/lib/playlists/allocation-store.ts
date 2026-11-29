import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1PlaylistAllocationStore} from './d1-allocation-store';
import * as source from '@/lib/actions/playlists/postgres-store';
import type {UserPlaylistType} from '@tsukimi/db';
export type ResolvedPlaylistImport=Parameters<typeof source.importResolvedPlaylist>[1];
export type OwnedPlaylist=NonNullable<Awaited<ReturnType<typeof source.getOwnedPlaylist>>>;
export interface PlaylistAllocationStore {
  createBoundedPlaylist:typeof source.createBoundedPlaylist;
  addBoundedPlaylistItem:typeof source.addBoundedPlaylistItem;
  ensureDefaultPlaylist:typeof source.ensureDefaultPlaylist;
  findFirstPlaylist(userId:string,type:UserPlaylistType):Promise<OwnedPlaylist|null>;
  findPlaylistIdByName(userId:string,type:UserPlaylistType,name:string):Promise<string|null>;
  getOwnedPlaylist(userId:string,playlistId:string,type:UserPlaylistType):Promise<OwnedPlaylist|null>;
  nextItemOrder(playlistId:string):Promise<number>;
  updateItemOrder:typeof source.updateItemOrder;
  importResolvedPlaylist:typeof source.importResolvedPlaylist;
}
/** The source remains selected until complete website cutover verification. */
export function getPlaylistAllocationStore():PlaylistAllocationStore {return getNativeWebStore(createD1PlaylistAllocationStore)??source;}
