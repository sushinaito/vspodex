import { describe, expect, it } from 'vitest';
import { ordinal, rosterMoments, scheduleWindow, type RosterMember } from './roster-calendar';

const jst = (local: string) => new Date(`${local}+09:00`);
const member = (slug: string, birthday: string | null, debutDate: string | null): RosterMember => ({
  slug,
  name: { ja: slug, en: slug },
  color: '#ffffff',
  avatar: null,
  birthday,
  debutDate,
});

describe('scheduleWindow', () => {
  it('runs from JST midnight today through the same date next month, that whole day included', () => {
    const { start, last, end } = scheduleWindow(jst('2026-10-08T21:40:00'));
    expect(new Date(start).toISOString()).toBe('2026-10-07T15:00:00.000Z');
    expect(new Date(last).toISOString()).toBe('2026-11-07T15:00:00.000Z');
    expect(new Date(end).toISOString()).toBe('2026-11-08T15:00:00.000Z');
  });

  it('uses the JST date, not the UTC one, just after JST midnight', () => {
    const { start } = scheduleWindow(jst('2026-10-09T00:30:00'));
    expect(new Date(start).toISOString()).toBe('2026-10-08T15:00:00.000Z');
  });

  it('clamps to the last day of a shorter next month', () => {
    const at = (local: string) => {
      const { last, end } = scheduleWindow(jst(local));
      return [new Date(last).toISOString(), new Date(end).toISOString()];
    };
    expect(at('2027-01-31T12:00:00')).toEqual(['2027-02-27T15:00:00.000Z', '2027-02-28T15:00:00.000Z']);
    expect(at('2028-01-31T12:00:00')).toEqual(['2028-02-28T15:00:00.000Z', '2028-02-29T15:00:00.000Z']);
    expect(at('2026-12-15T12:00:00')).toEqual(['2027-01-14T15:00:00.000Z', '2027-01-15T15:00:00.000Z']);
  });
});

describe('rosterMoments', () => {
  const now = jst('2026-10-08T21:40:00');

  it('lists birthdays inside the window and skips those outside it', () => {
    const moments = rosterMoments(
      [member('toto', '10-10', null), member('hinano', '11-11', null), member('past', '10-07', null), member('today', '10-08', null)],
      now,
    );
    expect(moments.map((m) => [m.type, m.at, m.members.map((x) => x.slug)])).toEqual([
      ['birthday', '2026-10-08T00:00:00+09:00', ['today']],
      ['birthday', '2026-10-10T00:00:00+09:00', ['toto']],
    ]);
  });

  it('includes the final displayed date', () => {
    const moments = rosterMoments([member('edge', '11-08', null), member('after', '11-09', null)], now);
    expect(moments.map((m) => [m.at, m.members.map((x) => x.slug)])).toEqual([['2026-11-08T00:00:00+09:00', ['edge']]]);
  });

  it('counts debut anniversaries in whole years and skips the debut itself', () => {
    const moments = rosterMoments([member('ren', null, '2020-10-18'), member('fresh', null, '2026-10-20')], now);
    expect(moments).toEqual([{ type: 'anniversary', at: '2026-10-18T00:00:00+09:00', years: 6, members: [expect.objectContaining({ slug: 'ren' })] }]);
  });

  it('groups members who share the day and the occasion', () => {
    const moments = rosterMoments([member('sumire', '04-02', '2018-10-20'), member('nazuna', '04-02', '2018-10-20')], now);
    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({ type: 'anniversary', years: 8 });
    expect(moments[0]!.members.map((m) => m.slug)).toEqual(['sumire', 'nazuna']);
  });

  it('crosses the year boundary', () => {
    const moments = rosterMoments([member('saine', '01-05', '2026-01-14')], jst('2026-12-20T10:00:00'));
    expect(moments.map((m) => [m.type, m.at, m.years])).toEqual([
      ['birthday', '2027-01-05T00:00:00+09:00', null],
      ['anniversary', '2027-01-14T00:00:00+09:00', 1],
    ]);
  });

  it('observes a leap-day birthday on Feb 28 in other years', () => {
    expect(rosterMoments([member('leap', '02-29', null)], jst('2027-02-20T10:00:00')).map((m) => m.at)).toEqual(['2027-02-28T00:00:00+09:00']);
    expect(rosterMoments([member('leap', '02-29', null)], jst('2028-02-20T10:00:00')).map((m) => m.at)).toEqual(['2028-02-29T00:00:00+09:00']);
  });

  it('ignores malformed calendar fields instead of inventing dates', () => {
    expect(rosterMoments([member('bad', '13-01', 'soon'), member('worse', '2-3', '2020-02-30')], now)).toEqual([]);
  });

  it('orders by day, anniversaries before birthdays on the same day', () => {
    const moments = rosterMoments([member('a', '10-20', null), member('b', null, '2019-10-20')], now);
    expect(moments.map((m) => m.type)).toEqual(['anniversary', 'birthday']);
  });
});

describe('ordinal', () => {
  it('uses English ordinal suffixes', () => {
    expect([1, 2, 3, 4, 8, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual([
      '1st', '2nd', '3rd', '4th', '8th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th',
    ]);
  });
});
