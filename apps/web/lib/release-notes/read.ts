import 'server-only';
import { getReleaseNoteStore } from '@/lib/release-notes/store';
import { cachedQuery } from '@/lib/cached-query';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { mediaBaseUrl, parseStoredItems, type ReleaseNote } from './model';

/** Invalidated by every admin save, so readers see a publish immediately. */
export const RELEASE_NOTES_TAG = 'release-notes';

/**
 * Published notes, newest first. One small query per cache fill: the entry is
 * shared by every locale, the page and the sidebar's latest-id endpoint, and
 * only refills after a save (tag) or the one-day safety expiry. Page views
 * never reach Postgres.
 */
const loadPublished = cachedQuery(
  async (): Promise<ReleaseNote[]> => {
    const rows = await getReleaseNoteStore().published();
    const base = mediaBaseUrl();
    return rows
      .map((row) => ({ id: row.releaseDate, items: parseStoredItems(row.items, base) }))
      .filter((note) => note.items.length > 0);
  },
  ['release-notes:published:v1'],
  { revalidate: 86_400, tags: [RELEASE_NOTES_TAG] },
);

export async function getPublishedReleaseNotes(): Promise<ReleaseNote[]> {
  if (skipBuildTimeQuery()) return [];
  return loadPublished();
}
