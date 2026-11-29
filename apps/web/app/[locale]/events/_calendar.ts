import type { NewsItem } from '@/lib/news/model';

/**
 * "Add to Google Calendar" for the /events schedule: Google's event template
 * link, which opens a pre-filled event the visitor saves themselves. No API,
 * no key, nothing stored; every visitor gets the same link, so pages stay in
 * the shared cache.
 */
export interface CalendarEvent {
  title: string;
  details: string;
  /** `YYYYMMDDTHHMMSSZ` (UTC) or, for an all-day event, `YYYYMMDD`. */
  start: string;
  /** Exclusive for an all-day event (the next day). */
  end: string;
  allDay: boolean;
}

const HOUR = 3_600_000;
const JST = 9 * HOUR;
/** Only a start is known: a stream runs about two hours, anything else gets one. */
const STREAM_LENGTH = 2 * HOUR;
const DEFAULT_LENGTH = HOUR;
/** An item whose end is this close to its start is one occasion; a longer window is reminded at its start. */
const SINGLE_OCCASION = 12 * HOUR;
/** A deadline is a short reminder that ends at it. */
const REMINDER = 30 * 60_000;

const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
/** The JST calendar date of `ms`, as YYYYMMDD. */
const jstDate = (ms: number) => new Date(ms + JST).toISOString().slice(0, 10).replace(/-/g, '');
const allDay = (ms: number) => ({ start: jstDate(ms), end: jstDate(ms + 24 * HOUR), allDay: true });
/** Midnight JST: the item gives a date but no time. */
const dateOnly = (ms: number) => (ms + JST) % (24 * HOUR) === 0;

/** The calendar event for a schedule moment: a start (stream, release, event) or a deadline. */
export function momentEvent(
  moment: { item: NewsItem; at: string; type: 'start' | 'end' },
  text: { title: string; summary: string; closes: string },
  links: string[],
): CalendarEvent {
  const at = Date.parse(moment.at);
  const details = [text.summary, links.join('\n')].filter(Boolean).join('\n\n');
  const title = moment.type === 'end' ? `${text.closes} · ${text.title}` : text.title;
  if (dateOnly(at)) return { title, details, ...allDay(at) };
  if (moment.type === 'end') return { title, details, start: utc(at - REMINDER), end: utc(at), allDay: false };
  const ends = moment.item.endsAt ? Date.parse(moment.item.endsAt) : NaN;
  const end = ends > at && ends - at <= SINGLE_OCCASION ? ends : at + (moment.item.kind === 'stream' ? STREAM_LENGTH : DEFAULT_LENGTH);
  return { title, details, start: utc(at), end: utc(end), allDay: false };
}

/**
 * An event that runs over several days (the schedule shows it on each): one all-day event from its JST start
 * date through its JST end date, as Google Calendar shows a multi-day event.
 */
export function spanEvent(item: NewsItem, text: { title: string; summary: string }, links: string[]): CalendarEvent {
  const details = [text.summary, links.join('\n')].filter(Boolean).join('\n\n');
  return {
    title: text.title, details, start: jstDate(Date.parse(item.startsAt!)), end: jstDate(Date.parse(item.endsAt!) + 24 * HOUR), allDay: true,
  };
}

/** A birthday or debut anniversary: an all-day event on its JST date. */
export function rosterEvent(moment: { at: string }, title: string, links: string[]): CalendarEvent {
  return { title, details: links.join('\n'), ...allDay(Date.parse(moment.at)) };
}

export function googleCalendarUrl(event: CalendarEvent): string {
  const params = new URLSearchParams({ action: 'TEMPLATE', text: event.title, dates: `${event.start}/${event.end}`, details: event.details });
  return `https://calendar.google.com/calendar/render?${params}`;
}
