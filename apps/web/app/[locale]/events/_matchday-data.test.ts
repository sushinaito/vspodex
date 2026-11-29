import { describe, expect, it } from 'vitest';
import { LOCALES, translate, type Locale } from '@/lib/i18n';
import type { NewsItem } from '@/lib/news/model';
import { heroTags, matchDay, MAX_SPANS, type ScheduleEntry } from './_matchday-data';

// The featured tile labels its moment and its kind. In Chinese a stream's moment
// and kind are both 直播 (Japanese: 配信), so the hero read "下一個 直播 直播".
const tr = (locale: Locale) => (key: Parameters<typeof translate>[1], values?: Record<string, string | number>) => translate(locale, key, values);
const item = (kind: NewsItem['kind']) => ({ kind }) as NewsItem;

describe('heroTags', () => {
  it('never shows the same label twice', () => {
    for (const locale of LOCALES) {
      for (const kind of ['stream', 'merch', 'event', 'game'] as const) {
        for (const type of ['start', 'end'] as const) {
          const tags = heroTags(item(kind), type, tr(locale));
          expect(new Set(tags).size, `${locale} ${kind} ${type}`).toBe(tags.length);
        }
      }
    }
  });

  it('keeps both labels when they differ', () => {
    expect(heroTags(item('stream'), 'start', tr('en'))).toEqual(['On air', 'Stream']);
    expect(heroTags(item('stream'), 'start', tr('zh-Hant'))).toEqual(['直播']);
    expect(heroTags(item('merch'), 'end', tr('zh-Hant'))).toEqual(['截止', '周邊']);
  });
});

// Owner, 2026-10-10: the GiGO figure release (merch, from Oct 10 00:00 JST, no end) vanished from the
// schedule the moment it started, and multi-day items showed on one day only. Selling goods (merch, an
// online collab or campaign) keeps a start chip and a close chip; an event people can go to in person (kind
// "event": a collab café or restaurant, a pop-up, a store or arcade campaign, a venue) shows on every day it
// covers, like a multi-day event in Google Calendar. Failure modes: a started item drops off
// today; a selling window fills every day; an event shows on one day only; a long event list floods the page.
describe('schedule entries', () => {
  const now = new Date('2026-10-09T16:38:00Z'); // Oct 10, 01:38 JST
  const news = (id: string, kind: NewsItem['kind'], startsAt: string | null, endsAt: string | null) =>
    ({ id, kind, importance: 2, title: { en: id }, summary: { en: 's' }, members: [], startsAt, endsAt, sources: [], imageUrl: null }) as NewsItem;
  const plan = (items: NewsItem[]) => {
    const out: Record<string, string[]> = {};
    for (const d of matchDay(items, [], now).days) {
      for (const e of d.entries as ScheduleEntry[]) {
        if (e.source !== 'news') continue;
        const tag = e.type === 'span' ? `span:${e.span}` : e.past ? `${e.type}:past` : e.type;
        (out[e.item.id] ??= []).push(`${d.day} ${tag}`);
      }
    }
    return out;
  };

  it('keeps a release that started earlier today on today, marked past', () => {
    expect(plan([news('gigo', 'merch', '2026-10-09T15:00:00Z', null)])).toEqual({ gigo: ['2026-10-10 start:past'] });
  });

  it('shows a selling window only on its start day and its closing day', () => {
    expect(plan([
      news('preorder', 'merch', '2026-10-12T10:00:00Z', '2026-10-18T14:59:00Z'),
      news('steelseries', 'collab', '2026-09-27T15:00:00Z', '2026-10-27T14:59:00Z'),
      news('calendar', 'merch', '2026-10-06T10:00:00Z', '2026-10-20T14:59:00Z'),
    ])).toEqual({
      preorder: ['2026-10-12 start', '2026-10-18 end'],
      steelseries: ['2026-10-27 end'],
      calendar: ['2026-10-20 end'],
    });
  });

  it('shows a same-day window once: its next moment, or its start once both have passed', () => {
    expect(plan([
      news('lottery', 'merch', '2026-10-09T15:00:00Z', '2026-10-10T14:59:00Z'),
      news('morning', 'event', '2026-10-09T15:30:00Z', '2026-10-09T16:00:00Z'),
      news('evening', 'event', '2026-10-10T09:00:00Z', '2026-10-10T12:00:00Z'),
    ])).toEqual({ lottery: ['2026-10-10 end'], morning: ['2026-10-10 start:past'], evening: ['2026-10-10 start'] });
  });

  it('shows an event on every day it covers, from today when it started earlier', () => {
    expect(plan([
      news('fes', 'event', '2026-10-15T01:00:00Z', '2026-10-17T09:00:00Z'),
      news('popup', 'event', '2026-10-01T01:00:00Z', '2026-10-12T10:00:00Z'),
    ])).toEqual({
      fes: ['2026-10-15 span:start', '2026-10-16 span:continue', '2026-10-17 span:end'],
      popup: ['2026-10-10 span:ongoing', '2026-10-11 span:continue', '2026-10-12 span:end'],
    });
  });

  it('cuts an event at the end of the schedule, and leaves an overnight event to one day', () => {
    const long = plan([news('exhibition', 'event', '2026-10-20T01:00:00Z', '2026-12-31T09:00:00Z')]).exhibition!;
    expect(long[0]).toBe('2026-10-20 span:start');
    // The schedule runs from today through the same date next month (Oct 10 – Nov 10).
    expect(long.at(-1)).toBe('2026-11-10 span:continue');
    expect(long).toHaveLength(22);
    expect(plan([news('night', 'event', '2026-10-11T13:00:00Z', '2026-10-11T17:00:00Z')])).toEqual({ night: ['2026-10-11 start'] });
  });

  it(`spans at most ${MAX_SPANS} events, the soonest to close first; the rest keep their start and close`, () => {
    const events = Array.from({ length: MAX_SPANS + 1 }, (_, i) => news(`e${i}`, 'event', '2026-10-12T01:00:00Z', `2026-10-${14 + i}T09:00:00Z`));
    const out = plan(events);
    for (let i = 0; i < MAX_SPANS; i++) expect(out[`e${i}`]![0], `e${i}`).toBe('2026-10-12 span:start');
    expect(out[`e${MAX_SPANS}`]).toEqual(['2026-10-12 start', `2026-10-${14 + MAX_SPANS} end`]);
  });

  it('puts spanning events first in a day and keeps the featured item the next moment', () => {
    const day = matchDay([news('stream', 'stream', '2026-10-15T10:00:00Z', null), news('fes', 'event', '2026-10-14T01:00:00Z', '2026-10-16T09:00:00Z')], [], now);
    const oct15 = day.days.find((d) => d.day === '2026-10-15')!.entries as ScheduleEntry[];
    expect(oct15.map((e) => (e.source === 'news' ? e.item.id : ''))).toEqual(['fes', 'stream']);
    expect(day.hero).toMatchObject({ item: { id: 'fes' }, type: 'start', at: '2026-10-14T01:00:00Z' });
  });
});
