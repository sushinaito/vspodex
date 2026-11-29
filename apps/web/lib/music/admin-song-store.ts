import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1AdminSongStore} from './d1-admin-song-store';
import type {SongType} from '@tsukimi/db';
import {createPostgresAdminSongStore} from './postgres-admin-song-store';
export interface SongUpdate {
 canonicalTitle:string;romanizedTitle:string|null;originalArtist:string|null;songType:SongType;
 releaseYear:number|null;language:string|null;isVspoOriginal:boolean;notes:string|null;tags:string[];
}
export type AdminSongStore=ReturnType<typeof createPostgresAdminSongStore>;
/** Source remains default until full website cutover verification. */
export function getAdminSongStore():AdminSongStore {return getNativeWebStore(createD1AdminSongStore)??createPostgresAdminSongStore();}
