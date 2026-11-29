import type { NewsItem, NewsMember } from './model';
import { japaneseName, titleCase } from './names';
import type { StoredNews } from './read';
import { rosterMoments, type RosterMember, type RosterMoment } from './roster-calendar';
import type { NewsRosterStore, RosterRow } from './roster-store';
import { itemKey, linksOut, linkWants, pickStreamLinks, refHref, refLink, rosterKey, type StreamLink } from './stream-links';

/**
 * What one /events refresh assembles; the page maps it per locale. `links` is
 * what tiles open; `windowLinks` and `refLinks` are each lookup's own results,
 * kept so a later refresh whose lookup fails reuses only that lookup's.
 */
export type Loaded = {
  stored: StoredNews[];
  rows: RosterRow[];
  links: [string, StreamLink][];
  windowLinks?: [string, StreamLink][];
  refLinks?: [string, StreamLink][];
};

export interface PageLoaderDeps {
  /** The news feed; throws when NEWS_DB is unavailable. */
  readFeed(now: Date): Promise<StoredNews[]>;
  /** Roster calendar rows; throws when APP_DB is unavailable. */
  loadRoster(): Promise<RosterRow[]>;
  store(): NewsRosterStore;
}


export function toRoster(rows: RosterRow[]): RosterMember[] {
  return rows.map((r) => ({
    slug: r.slug,
    name: { ja: japaneseName(r.displayName, r.aliases), en: titleCase(r.slug) },
    color: r.accentColor,
    avatar: r.avatarUrl,
    birthday: r.birthday,
    debutDate: r.debutDate,
  }));
}

export function toItem(stored: StoredNews, bySlug: Map<string, RosterMember>, locale: string): NewsItem {
  const members: NewsMember[] = stored.members.flatMap((slug) => {
    const m = bySlug.get(slug);
    return m ? [{ slug, name: locale === 'en' ? m.name.en : m.name.ja, avatar: m.avatar, color: m.color }] : [];
  });
  return {
    id: stored.id,
    kind: stored.kind,
    importance: stored.importance,
    title: stored.title,
    summary: stored.summary,
    members,
    startsAt: stored.startsAt,
    endsAt: stored.endsAt,
    imageUrl: stored.imageUrl,
    streamRef: stored.streamRef,
    linkUrl: stored.linkUrl,
    lastPostedAt: stored.lastPostedAt,
    official: stored.official,
    sources: stored.sources.map((s) => ({ url: `https://x.com/${s.handle}/status/${s.statusId}`, handle: s.handle, postedAt: s.postedAt, official: s.official })),
  };
}

/** What a tile's link was chosen from: a previous link stays valid only while this is unchanged. */
const itemInputs = (s: StoredNews, channels: Map<string, string>) =>
  JSON.stringify([s.kind, s.startsAt, s.streamRef, s.members.map((slug) => channels.get(slug) ?? null)]);
const momentInputs = (m: RosterMoment, channels: Map<string, string>) =>
  JSON.stringify(m.members.map((x) => channels.get(x.slug) ?? null));

/** Tile key → the inputs its link was chosen from, for the previous refresh. */
function previousInputs(previous: Loaded, now: Date): Map<string, string> {
  const channels = new Map(previous.rows.map((r) => [r.slug, r.id]));
  const out = new Map<string, string>();
  for (const s of previous.stored) out.set(`item:${s.id}`, itemInputs(s, channels));
  for (const m of rosterMoments(toRoster(previous.rows), now)) out.set(rosterKey(m), momentInputs(m, channels));
  return out;
}

/**
 * One refresh of the page's data. A feed or roster failure rejects, so the
 * snapshot keeps the last good page rather than caching an empty one.
 *
 * Stream links are a nicety, and their two lookups (time windows, stored
 * references) fail independently. A lookup that worked replaces its previous
 * results, even with none. A lookup that failed reuses only its own previous
 * results, and only for tiles whose link inputs (kind, start, stream
 * reference, member channels) are unchanged; any other tile falls back to its
 * verified X post or channel page. A reference the stored-reference lookup
 * declines also removes a window link to that same stream, so neither saved
 * map can bring it back.
 */
export function createNewsPageLoader(deps: PageLoaderDeps) {
  return async function load(now: Date, previous?: Loaded): Promise<Loaded> {
    const stored = await deps.readFeed(now);
    const rows = await deps.loadRoster();
    const roster = toRoster(rows);
    const channelIds = new Map(rows.map((r) => [r.slug, r.id]));
    const bySlug = new Map(roster.map((m) => [m.slug, m]));
    const items = stored.map((s) => toItem(s, bySlug, 'ja'));
    const moments = rosterMoments(roster, now);
    const store = deps.store();

    const inputs = new Map<string, string>([
      ...stored.map((s): [string, string] => [`item:${s.id}`, itemInputs(s, channelIds)]),
      ...moments.map((m): [string, string] => [rosterKey(m), momentInputs(m, channelIds)]),
    ]);
    const before = previous ? previousInputs(previous, now) : new Map<string, string>();
    /** A failed lookup's previous results, for tiles whose inputs did not change. */
    const reuse = (old: [string, StreamLink][] | undefined) =>
      new Map((old ?? []).filter(([key]) => inputs.has(key) && inputs.get(key) === before.get(key)));

    let windowLinks: Map<string, StreamLink>;
    try {
      windowLinks = pickStreamLinks(moments, items, await store.streams(linkWants(items, moments, channelIds)));
    } catch (error) {
      console.error('[news] stream window lookup unavailable', error instanceof Error ? error.message : error);
      windowLinks = reuse(previous?.windowLinks);
    }
    // An item that links out to its stream never opens a watch page, whatever a lookup or a saved result says.
    for (const item of items) if (linksOut(item)) windowLinks.delete(itemKey(item));
    // Every distinct reference to a stream VspoDex plays (≤ the feed's 140 items), so an older item is not
    // crowded out. Link-out streams (TwitCasting, niconico, a Twitch channel) are never looked up.
    const refs = [...new Set(items.flatMap((i) => (i.streamRef && refHref(i.streamRef) ? [i.streamRef] : [])))];
    let refLinks: Map<string, StreamLink>;
    try {
      const known = new Map(refs.length ? (await store.storedRefs(refs)).map((r) => [r.ref, r.slug]) : []);
      refLinks = new Map();
      for (const item of items) {
        // A link-out stream is never a watch page, and says nothing about a window match.
        if (!item.streamRef || !refHref(item.streamRef)) continue;
        const link = refLink(item.streamRef, known, item.members.map((m) => m.slug));
        if (link) refLinks.set(itemKey(item), link);
        // The store just declined this reference (absent, hidden or another member's
        // channel): a window link to the same stream, cached or fresh, goes too.
        else if (windowLinks.get(itemKey(item))?.href === refHref(item.streamRef)) windowLinks.delete(itemKey(item));
      }
    } catch (error) {
      console.error('[news] stored stream lookup unavailable', error instanceof Error ? error.message : error);
      refLinks = reuse(previous?.refLinks);
    }

    // A stream the post itself names wins over a time-window match.
    const links = new Map(windowLinks);
    for (const [key, link] of refLinks) links.set(key, link);
    return { stored, rows, links: [...links], windowLinks: [...windowLinks], refLinks: [...refLinks] };
  };
}
