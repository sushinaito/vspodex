import { pickLocalizedText, type Locale } from '@/lib/i18n';

/**
 * One VSPO news item on /events. Items are found on X by the hourly Grok Bot
 * routine and written through the news MCP endpoint; the page only reads them.
 */
export { NEWS_KINDS, type NewsKind, type NewsText } from './kinds';
import type { NewsKind, NewsText } from './kinds';

export interface NewsSource {
  /** Canonical `https://x.com/<handle>/status/<id>`. */
  url: string;
  /** Without the @. */
  handle: string;
  /** From the post ID itself (X IDs carry their creation time). */
  postedAt: string;
  /** @Vspo77, an official VSPO account, or a member's own account. */
  official: boolean;
}

export interface NewsMember {
  slug: string;
  name: string;
  avatar: string | null;
  /** The member's roster accent colour (`channel.accent_color`). */
  color: string | null;
}

export interface NewsItem {
  id: string;
  kind: NewsKind;
  /** 3 = major official announcement, 1 = minor. */
  importance: 1 | 2 | 3;
  title: NewsText;
  summary: NewsText;
  members: NewsMember[];
  /** When the thing happens or opens (release, stream, event day). */
  startsAt: string | null;
  /** When it ends or closes (pre-order deadline, last event day). */
  endsAt: string | null;
  sources: NewsSource[];
  imageUrl: string | null;
  /**
   * The stream the post names: `youtube:<id>` / `twitch:<id>`, which may open its watch page, or a stream
   * the tile only links out to (TwitCasting, niconico, a Twitch channel; see lib/news/link-outs.ts).
   */
  streamRef?: string | null;
  /** The official store, event or ticket page the post links to; the tile links out to it. */
  linkUrl?: string | null;
  /** The newest source post's time as stored; `sources` may hold only the first and newest few. */
  lastPostedAt?: string;
  /** Whether any of the item's stored posts is official, including ones `sources` leaves out. */
  official?: boolean;
}

export const newsText = (text: NewsText, locale: Locale): string =>
  pickLocalizedText(text as Record<string, string>, locale) ?? '';

/** The item's latest activity on X: its newest source post (a reminder bumps it). */
export function postedAt(item: NewsItem): string {
  return item.lastPostedAt ?? item.sources.reduce((max, s) => (s.postedAt > max ? s.postedAt : max), '');
}


const DAY_MS = 86_400_000;
const JST_MS = 9 * 3_600_000;

/** Whole JST calendar days from `now` to `iso` (0 = same JST day). */
export function jstDayDelta(iso: string, now: Date): number {
  const day = (ms: number) => Math.floor((ms + JST_MS) / DAY_MS);
  return day(Date.parse(iso)) - day(now.getTime());
}

/** The JST calendar date of an instant, as YYYY-MM-DD. */
export function jstDate(iso: string): string {
  return new Date(Date.parse(iso) + JST_MS).toISOString().slice(0, 10);
}


