import 'server-only';
import { desc, eq, getDb, releaseNote } from '@tsukimi/db';
import { cachedQuery } from '@/lib/cached-query';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { mediaBaseUrl, parseStoredItems, type ReleaseNote } from './model';

/** Invalidated by every admin save, so readers see a publish immediately. */
export const RELEASE_NOTES_TAG = 'release-notes';

/** Plenty for a changelog page; older releases can move to an archive later. */
const PUBLISHED_LIMIT = 60;

/**
 * Published notes, newest first. One small query per cache fill: the entry is
 * shared by every locale, the page and the sidebar's latest-id endpoint, and
 * only refills after a save (tag) or the one-day safety expiry. Page views
 * never reach Postgres.
 */
const loadPublished = cachedQuery(
  async (): Promise<ReleaseNote[]> => {
    const rows = await getDb()
      .select({ releaseDate: releaseNote.releaseDate, items: releaseNote.items })
      .from(releaseNote)
      .where(eq(releaseNote.status, 'published'))
      .orderBy(desc(releaseNote.releaseDate))
      .limit(PUBLISHED_LIMIT);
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
