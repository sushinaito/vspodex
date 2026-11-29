import { streamOut } from './link-outs';
import type { NewsItem } from './model';
import type { RosterMoment } from './roster-calendar';

/**
 * Where a post tile or schedule row should lead when a stream is about it:
 * a member's birthday or anniversary stream, or the stream a news item
 * announces. Without one, tiles keep their X post (or channel) link.
 */

export interface StreamLink {
  href: string;
  /** Always a VspoDex watch page: only streams we store, on the right channel, replace a tile's X link. */
  kind: 'watch';
}

/** One (channel, time window) lookup; `key` names the tile it is for. */
export interface LinkWant {
  key: string;
  channelId: string;
  /** UTC bounds without the zone, comparable with stored timestamps as text. */
  lo: string;
  hi: string;
}

export interface StreamCandidate {
  key: string;
  platform: 'youtube' | 'twitch';
  videoId: string;
  title: string;
  status: 'scheduled' | 'live' | 'ended';
  /** coalesce(actual_start_at, scheduled_start_at, created_at). */
  anchor: string;
}

const MINUTE = 60_000;
const BIRTHDAY = /誕生|生誕|バースデ|birthday|bday|生日/i;
const ANNIVERSARY = /周年|週年|anniversary|記念|纪念|紀念/i;
/** Kinds whose start time is a stream going live. */
const STREAMY = new Set(['stream', 'event', 'collab', 'milestone']);

const bound = (ms: number) => new Date(ms).toISOString().slice(0, 19);
/** Type, day and debut year: rows the calendar keeps apart (two anniversaries on one date) never share streams. */
export const rosterKey = (m: RosterMoment) => `roster:${m.type}:${m.at}:${m.years ?? ''}`;
export const itemKey = (item: NewsItem) => `item:${item.id}`;
const watch = (platform: string, videoId: string): StreamLink => ({ href: `/watch/${platform}/${encodeURIComponent(videoId)}`, kind: 'watch' });
/**
 * An item that names a stream on a site VspoDex does not play (TwitCasting, niconico, a Twitch channel) links out
 * to it and never takes a member's other stream in its time window as a watch link (review round 1, #1459).
 */
export const linksOut = (item: Pick<NewsItem, 'streamRef'>) => !!item.streamRef && !!streamOut(item.streamRef);

/** The lookups the page needs: each roster member on their day, each stream-like item around its start. */
export function linkWants(items: NewsItem[], moments: RosterMoment[], channelIds: Map<string, string>): LinkWant[] {
  const wants: LinkWant[] = [];
  for (const moment of moments) {
    const day = Date.parse(moment.at);
    // Birthday streams often open at midnight or run past it.
    const lo = bound(day - 3 * 60 * MINUTE);
    const hi = bound(day + 27 * 60 * MINUTE);
    for (const m of moment.members) {
      const channelId = channelIds.get(m.slug);
      if (channelId) wants.push({ key: rosterKey(moment), channelId, lo, hi });
    }
  }
  for (const item of items) {
    if (!item.startsAt || !STREAMY.has(item.kind) || linksOut(item)) continue;
    const at = Date.parse(item.startsAt);
    for (const m of item.members) {
      const channelId = channelIds.get(m.slug);
      if (channelId) wants.push({ key: itemKey(item), channelId, lo: bound(at - 90 * MINUTE), hi: bound(at + 90 * MINUTE) });
    }
  }
  return wants;
}

/** Choose one stream per tile: roster tiles need a matching title; items take the closest start. */
export function pickStreamLinks(moments: RosterMoment[], items: NewsItem[], candidates: StreamCandidate[]): Map<string, StreamLink> {
  const links = new Map<string, StreamLink>();
  for (const moment of moments) {
    const key = rosterKey(moment);
    const words = moment.type === 'birthday' ? BIRTHDAY : ANNIVERSARY;
    const hit = candidates
      .filter((c) => c.key === key && words.test(c.title))
      .sort((a, b) => a.anchor.localeCompare(b.anchor))[0];
    if (hit) links.set(key, watch(hit.platform, hit.videoId));
  }
  for (const item of items) {
    if (!item.startsAt || linksOut(item)) continue;
    const key = itemKey(item);
    const at = Date.parse(item.startsAt);
    const hit = candidates
      .filter((c) => c.key === key)
      .sort((a, b) => Math.abs(Date.parse(a.anchor) - at) - Math.abs(Date.parse(b.anchor) - at))[0];
    if (hit) links.set(key, watch(hit.platform, hit.videoId));
  }
  return links;
}

/**
 * A stream the post itself named. Grok's `stream_url` is only a claim: the
 * verified X post does not prove it names that video. The tile opens our
 * watch page only when we store the stream and it is on the channel of one of
 * the item's own members; otherwise the tile keeps its verified X post.
 * `stored` maps `platform:videoId` to the stream's channel slug.
 */
export function refLink(ref: string, stored: Map<string, string>, memberSlugs: string[]): StreamLink | null {
  const slug = stored.get(ref);
  if (!slug || !memberSlugs.includes(slug)) return null;
  const href = refHref(ref);
  return href ? { href, kind: 'watch' } : null;
}

/** Our watch page for a `platform:videoId` reference, or null for a malformed one. */
export function refHref(ref: string): string | null {
  const match = /^(youtube|twitch):([A-Za-z0-9_-]{5,20})$/.exec(ref);
  return match ? watch(match[1]!, match[2]!).href : null;
}
