import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1ClipReadStore } from './d1-read-store';
import { createPostgresClipReadStore } from './postgres-read-store';
export type ClipReadStore = ReturnType<typeof createPostgresClipReadStore>;
/** The trusted, inactive composition root owns native selection. Ordinary
 * requests retain PostgreSQL; no environment or viewer input selects D1. */
export function getClipReadStore(): ClipReadStore {
  return getNativeWebStore(createD1ClipReadStore) ?? createPostgresClipReadStore();
}
