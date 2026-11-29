import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1PlaylistContentStore} from './d1-content-store';
import {createPostgresPlaylistContentStore} from './postgres-content-store';
export type PlaylistContentStore=ReturnType<typeof createPostgresPlaylistContentStore>;
/** Default stays on PostgreSQL until the complete website cutover is verified. */
export function getPlaylistContentStore():PlaylistContentStore {return getNativeWebStore(createD1PlaylistContentStore)??createPostgresPlaylistContentStore();}
