import 'server-only';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { cachedQuery } from '@/lib/cached-query';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { withholdNativeResponse } from '@/lib/db/native-web-context';
import type { NewsItem } from './model';
import { createNewsPageLoader, toItem, toRoster } from './page-data';
import { readNewsFeed, type NewsDb } from './read';
import type { RosterMember } from './roster-calendar';
import { getNewsRosterStore, type RosterRow } from './roster-store';
import { createSnapshot } from './snapshot';
import { itemKey, rosterKey, type StreamLink } from './stream-links';

export interface NewsPageData {
  items: NewsItem[];
  roster: RosterMember[];
  /** Tile key (itemKey/rosterKey) → the stream it should open instead of X. */
  links: Map<string, StreamLink>;
  now: Date;
}

const FEED_TTL_MS = 60_000;

/** Roster calendar fields change on roster seeds, not per view: one shared fill an hour. */
const loadRoster = cachedQuery(
  async (): Promise<RosterRow[]> => getNewsRosterStore().calendar(),
  ['news:roster-calendar:v1'],
  { revalidate: 3600 },
);

function newsDb(): NewsDb | undefined {
  try {
    return getCloudflareContext().env.NEWS_DB as unknown as NewsDb | undefined;
  } catch {
    return undefined; // next dev: no Cloudflare bindings, so no news.
  }
}

// Resolved values only; see snapshot.ts for why a pending load is never shared.
const snapshot = createSnapshot(
  createNewsPageLoader({
    readFeed: async (now) => {
      const db = newsDb();
      return db ? readNewsFeed(db, now) : [];
    },
    loadRoster: () => loadRoster(),
    store: getNewsRosterStore,
  }),
  FEED_TTL_MS,
);

/**
 * Everything /events renders. One refresh per isolate per minute once warm
 * (the page also sits behind the 60 s CDN rule): one news batch, two APP_DB
 * stream lookups and the hourly roster fill. No session or cookie reads. A
 * failed refresh keeps the last good page; a cold isolate whose first load
 * fails renders an empty page that neither the snapshot nor the response
 * cache keeps.
 */
export async function getNewsPageData(locale: string): Promise<NewsPageData> {
  const now = new Date();
  if (skipBuildTimeQuery()) return { items: [], roster: [], links: new Map(), now };
  let loaded;
  try {
    loaded = await snapshot(now);
  } catch (error) {
    // Cold isolate, first load failed: render the empty page for this request
    // only. Neither the snapshot nor the shared response cache keeps it.
    console.error('[news] page data unavailable', error instanceof Error ? error.message : error);
    withholdNativeResponse();
    return { items: [], roster: [], links: new Map(), now };
  }
  const roster = toRoster(loaded.rows);
  const bySlug = new Map(roster.map((m) => [m.slug, m]));
  return { items: loaded.stored.map((s) => toItem(s, bySlug, locale)), roster, links: new Map(loaded.links), now };
}

export { itemKey, rosterKey };
