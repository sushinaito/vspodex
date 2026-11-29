import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ReleaseNoteStore} from './d1-store';
import type { ReleaseItem } from './model';
import { createPostgresReleaseNoteStore } from './postgres-store';

export interface ReleaseNoteWrite {
  id?: string;
  releaseDate: string;
  items: ReleaseItem[];
  publish: boolean;
}

export type ReleaseNoteStore = ReturnType<typeof createPostgresReleaseNoteStore>;

/** PostgreSQL remains authoritative until the complete website cutover is verified. */
export function getReleaseNoteStore(): ReleaseNoteStore {
  return getNativeWebStore(createD1ReleaseNoteStore)??createPostgresReleaseNoteStore();
}
