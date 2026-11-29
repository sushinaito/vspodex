import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1MusicPreferenceStore} from './d1-preference-store';
import {createPostgresMusicPreferenceStore} from './postgres-preference-store';
export interface PreferenceInput {performanceId:string|null;autoplayEnabled:boolean;volume:number}
export type MusicPreferenceStore=ReturnType<typeof createPostgresMusicPreferenceStore>;
/** Source remains default until full website cutover verification. */
export function getMusicPreferenceStore():MusicPreferenceStore {return getNativeWebStore(createD1MusicPreferenceStore)??createPostgresMusicPreferenceStore();}
