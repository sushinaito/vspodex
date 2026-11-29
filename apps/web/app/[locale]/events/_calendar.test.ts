import { describe, expect, it } from 'vitest';
import type { NewsItem } from '@/lib/news/model';
import { googleCalendarUrl, momentEvent, rosterEvent, spanEvent, type CalendarEvent } from './_calendar';

// "Add to Google Calendar" on the /events schedule (owner, 2026-10-09).
// Failure modes: a wrong or local-time date range (Google reads basic-format
// UTC with Z, and all-day ranges as dates with an exclusive end); a deadline
// added as an event that starts at the deadline; a JST-midnight date shifted
// to the previous day; titles or links that do not survive URL encoding.
const item = (patch: Partial<NewsItem>): NewsItem =>
  ({ id: 'x-1', kind: 'merch', importance: 2, title: { en: 't' }, summary: { en: 's' }, members: [], startsAt: null, endsAt: null,
    imageUrl: null, streamRef: null, sources: [], ...patch }) as NewsItem;
const text = { title: 'VSPO! LOOK CLIP「会議です！TEE」', summary: 'On sale Oct 13 at 19:00 JST.', closes: 'Closes' };
const links = ['https://www.vspodex.app/watch/youtube/zpm1LqzOqgk', 'https://www.vspodex.app/en/events'];
const params = (url: string) => Object.fromEntries(new URL(url).searchParams);

describe('momentEvent', () => {
  it('gives a stream two hours from its start, in UTC basic format', () => {
    const e = momentEvent({ item: item({ kind: 'stream', startsAt: '2026-10-10T10:00:00Z' }), at: '2026-10-10T10:00:00Z', type: 'start' }, text, links);
    expect(e).toMatchObject({ start: '20261010T100000Z', end: '20261010T120000Z', allDay: false, title: text.title });
  });

  it('gives a release or start one hour, or the item\'s own end when it is the same occasion', () => {
    const release = momentEvent({ item: item({ startsAt: '2026-10-13T10:00:00Z' }), at: '2026-10-13T10:00:00Z', type: 'start' }, text, links);
    expect([release.start, release.end]).toEqual(['20261013T100000Z', '20261013T110000Z']);
    const live = item({ kind: 'event', startsAt: '2026-10-20T09:00:00Z', endsAt: '2026-10-20T13:00:00Z' });
    expect(momentEvent({ item: live, at: live.startsAt!, type: 'start' }, text, links)).toMatchObject({ start: '20261020T090000Z', end: '20261020T130000Z' });
    // A two-week order window is not one event: its start is.
    const window = item({ startsAt: '2026-10-06T10:00:00Z', endsAt: '2026-10-20T14:59:00Z' });
    expect(momentEvent({ item: window, at: window.startsAt!, type: 'start' }, text, links)).toMatchObject({ start: '20261006T100000Z', end: '20261006T110000Z' });
  });

  it('turns a deadline into a short reminder that ends at the deadline', () => {
    const e = momentEvent({ item: item({ endsAt: '2026-10-09T14:59:00Z' }), at: '2026-10-09T14:59:00Z', type: 'end' }, text, links);
    expect(e).toMatchObject({ start: '20261009T142900Z', end: '20261009T145900Z', allDay: false, title: `Closes · ${text.title}` });
  });

  it('makes a date without a time an all-day event on its JST date', () => {
    // 2026-10-30 00:00 JST is 2026-10-29T15:00Z: the day must stay the 30th.
    const e = momentEvent({ item: item({ startsAt: '2026-10-29T15:00:00Z' }), at: '2026-10-29T15:00:00Z', type: 'start' }, text, links);
    expect(e).toMatchObject({ start: '20261030', end: '20261031', allDay: true });
  });

  it('puts the summary and the links in the details', () => {
    const e = momentEvent({ item: item({ startsAt: '2026-10-13T10:00:00Z' }), at: '2026-10-13T10:00:00Z', type: 'start' }, text, links);
    expect(e.details).toBe(`${text.summary}\n\n${links[0]}\n${links[1]}`);
  });
});

// An event that spans days becomes one all-day event across its JST dates, as Google Calendar shows a
// multi-day event (owner, 2026-10-10). Failure: a one-hour reminder at its start, or a UTC date range.
describe('spanEvent', () => {
  it('is an all-day event from its JST start date through its JST end date', () => {
    const fes = item({ kind: 'event', startsAt: '2026-10-15T01:00:00Z', endsAt: '2026-10-17T09:00:00Z' });
    expect(spanEvent(fes, text, links)).toEqual({ title: text.title, details: `${text.summary}\n\n${links.join('\n')}`, start: '20261015', end: '20261018', allDay: true });
    // Ending at 23:59 JST (14:59Z) and starting at JST midnight (15:00Z the day before) keep their JST dates.
    const week = item({ kind: 'event', startsAt: '2026-10-19T15:00:00Z', endsAt: '2026-10-25T14:59:00Z' });
    expect(spanEvent(week, text, links)).toMatchObject({ start: '20261020', end: '20261026', allDay: true });
  });
});

describe('rosterEvent', () => {
  it('is an all-day event on the JST date, crossing a month end', () => {
    expect(rosterEvent({ at: '2026-10-31T00:00:00+09:00' }, 'Kogara Toto\'s birthday', links)).toEqual({
      title: 'Kogara Toto\'s birthday', details: links.join('\n'), start: '20261031', end: '20261101', allDay: true,
    } satisfies CalendarEvent);
  });
});

describe('googleCalendarUrl', () => {
  it('builds Google\'s event template link, with every field surviving encoding', () => {
    const event = momentEvent({ item: item({ startsAt: '2026-10-13T10:00:00Z' }), at: '2026-10-13T10:00:00Z', type: 'start' }, text, links);
    const url = googleCalendarUrl(event);
    expect(url.startsWith('https://calendar.google.com/calendar/render?')).toBe(true);
    expect(params(url)).toEqual({ action: 'TEMPLATE', text: text.title, dates: '20261013T100000Z/20261013T110000Z', details: event.details });
  });
});
