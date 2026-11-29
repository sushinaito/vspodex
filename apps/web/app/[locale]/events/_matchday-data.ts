import { jstDate, jstDayDelta, postedAt, type NewsItem } from '@/lib/news/model';
import { rosterMoments, scheduleWindow, type RosterMember, type RosterMoment } from '@/lib/news/roster-calendar';
import { kindLabel, nextMoment, type T } from './_parts';

export interface Moment {
  item: NewsItem;
  at: string;
  /** It opens/airs/releases, or it closes. */
  type: 'start' | 'end';
}

/**
 * Where a spanning event's row sits in its run of days: its first day, the first day shown when it began
 * earlier, a day in between, or its last day.
 */
export type SpanPart = 'start' | 'ongoing' | 'continue' | 'end';

export type ScheduleEntry =
  /** A start or a close; `past` once its time today has passed. */
  | ({ source: 'news'; past: boolean } & Moment)
  /** One day of an event that spans several days; `at` is that day's JST midnight. */
  | { source: 'news'; type: 'span'; item: NewsItem; at: string; span: SpanPart; past: false }
  | ({ source: 'roster' } & RosterMoment);

export interface ScheduleDay {
  day: string;
  /** JST days from today (0 = today). */
  delta: number;
  entries: ScheduleEntry[];
}

export interface MatchDay {
  hero: Moment | null;
  days: ScheduleDay[];
  window: { start: number; last: number; end: number };
  reel: NewsItem[];
}

const DAY = 86_400_000;
const JST = 9 * 3_600_000;
/** A start and an end this close together are one occasion: one row, like a calendar event. */
const SINGLE_OCCASION = 12 * 3_600_000;
/** At most this many events span their days at once (each adds a row a day); the rest keep a start and a close. */
export const MAX_SPANS = 4;

const midnight = (ms: number) => Math.floor((ms + JST) / DAY) * DAY - JST;
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * An event people go to in person (a venue, a collab café or restaurant, a pop-up, a store or arcade
 * campaign) that runs over several days: the schedule shows it on each of them (owner, 2026-10-10).
 * Goods on sale, however long the window, show only where they start and close.
 */
function spansDays(item: NewsItem): boolean {
  if (item.kind !== 'event' || !item.startsAt || !item.endsAt) return false;
  const start = Date.parse(item.startsAt);
  const end = Date.parse(item.endsAt);
  return end - start > SINGLE_OCCASION && jstDate(item.endsAt) > jstDate(item.startsAt);
}

/** The rows one item adds to the schedule window, from today (00:00 JST) on. */
function itemEntries(item: NewsItem, spans: boolean, window: MatchDay['window'], now: Date): ScheduleEntry[] {
  const inWindow = (at: string) => Date.parse(at) >= window.start && Date.parse(at) < window.end;
  const moment = (type: Moment['type'], at: string): ScheduleEntry =>
    ({ source: 'news', item, at, type, past: Date.parse(at) < now.getTime() });
  if (spans) {
    const first = midnight(Date.parse(item.startsAt!));
    const last = midnight(Date.parse(item.endsAt!));
    const out: ScheduleEntry[] = [];
    for (let day = Math.max(first, window.start); day <= Math.min(last, window.last); day += DAY) {
      const span: SpanPart = day === last ? 'end' : day === first ? 'start' : day === window.start ? 'ongoing' : 'continue';
      out.push({ source: 'news', type: 'span', item, at: iso(day), span, past: false });
    }
    return out;
  }
  const { startsAt, endsAt } = item;
  // One occasion (an evening event, a one-day lottery): one row, its next moment, else its start once both passed.
  if (startsAt && endsAt && (Date.parse(endsAt) - Date.parse(startsAt) <= SINGLE_OCCASION || jstDate(startsAt) === jstDate(endsAt))) {
    const next = nextMoment(item, now);
    const at = next?.at ?? startsAt;
    return inWindow(at) ? [moment(next?.type ?? 'start', at)] : [];
  }
  return [
    ...(startsAt && inWindow(startsAt) ? [moment('start', startsAt)] : []),
    ...(endsAt && inWindow(endsAt) ? [moment('end', endsAt)] : []),
  ];
}

/**
 * Next up, the month ahead, and the posts. The featured item is the next moment to come. The schedule, from
 * today to the same date next month, shows each item where it starts and where it closes (today's even once
 * passed), an event people go to on every day it runs, and roster birthdays and debut anniversaries.
 */
export function matchDay(items: NewsItem[], roster: RosterMember[], now: Date): MatchDay {
  const window = scheduleWindow(now);
  const moments = items
    .map((item) => {
      const next = nextMoment(item, now);
      return next ? { item, ...next } : null;
    })
    .filter((m): m is Moment => m !== null)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const hero = moments[0] ?? null;
  // The events that span their days: those in the window, the soonest to close first.
  const spanning = new Set(items
    .filter((i) => spansDays(i) && Date.parse(i.endsAt!) >= window.start && Date.parse(i.startsAt!) < window.end)
    .sort((a, b) => Date.parse(a.endsAt!) - Date.parse(b.endsAt!))
    .slice(0, MAX_SPANS));
  // Spanning rows open their day (they sit at midnight); a stable sort keeps them ahead of roster rows.
  const rank = (e: ScheduleEntry) => (e.source === 'news' && e.type === 'span' ? 0 : 1);
  const entries: ScheduleEntry[] = [
    ...items.flatMap((item) => itemEntries(item, spanning.has(item), window, now)),
    ...rosterMoments(roster, now).map((m) => ({ source: 'roster' as const, ...m })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || rank(a) - rank(b));
  const days: ScheduleDay[] = [];
  for (const entry of entries) {
    const day = jstDate(entry.at);
    const last = days[days.length - 1];
    if (last?.day === day) last.entries.push(entry);
    else days.push({ day, delta: jstDayDelta(entry.at, now), entries: [entry] });
  }
  const reel = items.filter((i) => i !== hero?.item).sort((a, b) => postedAt(b).localeCompare(postedAt(a)));
  return { hero, days, window, reel };
}

/** Closes / On air / Release / Starts. */
export function tagFor(item: NewsItem, type: Moment['type'], t: T) {
  if (type === 'end') return t('news.tagCloses');
  if (item.kind === 'stream') return t('news.tagOnAir');
  if (item.kind === 'merch' || item.kind === 'game') return t('news.tagRelease');
  return t('news.tagStarts');
}

/** The featured tile's labels: its moment, then its kind unless that reads the same (zh 直播 / 直播, ja 配信 / 配信). */
export function heroTags(item: NewsItem, type: Moment['type'], t: T): string[] {
  const tag = tagFor(item, type, t);
  const kind = kindLabel(item.kind, t);
  return kind === tag ? [tag] : [tag, kind];
}

/** "Today", "Tomorrow" or the weekday date for a schedule day heading. */
export function dayLabel(day: ScheduleDay, locale: string, t: T) {
  if (day.delta === 0) return t('news.today');
  if (day.delta === 1) return t('news.startsTomorrow');
  return new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', weekday: 'short', timeZone: 'Asia/Tokyo' }).format(
    new Date(`${day.day}T12:00:00+09:00`),
  );
}
