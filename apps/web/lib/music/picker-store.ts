import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1MusicPickerStore} from './d1-picker-store';
import {createPostgresMusicPickerStore} from './postgres-picker-store';
export type MusicPickerStore=ReturnType<typeof createPostgresMusicPickerStore>;
/** PostgreSQL remains default until complete website cutover verification. */
export function getMusicPickerStore():MusicPickerStore {return getNativeWebStore(createD1MusicPickerStore)??createPostgresMusicPickerStore();}
