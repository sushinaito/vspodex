import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1SongCatalogStore} from './d1-catalog-store';
import {createPostgresSongCatalogStore} from './postgres-catalog-store';
export type SongCatalogStore=ReturnType<typeof createPostgresSongCatalogStore>;
/** Source remains default until full website cutover verification. */
export function getSongCatalogStore():SongCatalogStore {return getNativeWebStore(createD1SongCatalogStore)??createPostgresSongCatalogStore();}
