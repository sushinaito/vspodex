import { describe, expect, it } from 'vitest';
import { buildScheduleTimetable, formatJstTime, jstDateKey } from './schedule-timetable';

const row = (id: string, scheduledStartAt: string | null) => ({ id, scheduledStartAt });
const ids = (day: { rows: { id: string }[] }) => day.rows.map((r) => r.id);

// 2026-11-26 12:00 JST.
const NOON_JST = Date.parse('2026-11-26T03:00:00.000Z');

describe('jstDateKey', () => {
  it('files a time by its Japan date, not its UTC date', () => {
    expect(jstDateKey(Date.parse('2026-11-26T14:59:59.999Z'))).toBe('2026-11-26');
    expect(jstDateKey(Date.parse('2026-11-26T15:00:00.000Z'))).toBe('2026-11-27');
  });
});

describe('formatJstTime', () => {
  it('prints a 24-hour Japan time', () => {
    expect(formatJstTime('2026-11-26T09:00:00.000Z')).toBe('18:00');
    expect(formatJstTime('2026-11-26T15:30:00.000Z')).toBe('00:30');
    expect(formatJstTime('2026-11-26T14:05:00Z')).toBe('23:05');
  });
});

describe('buildScheduleTimetable', () => {
  it('splits rows into today and tomorrow by Japan date', () => {
    const days = buildScheduleTimetable(
      [
        row('today-evening', '2026-11-26T09:00:00.000Z'), // 18:00 JST 26th
        row('after-midnight', '2026-11-26T15:30:00.000Z'), // 00:30 JST 27th
        row('tomorrow-late', '2026-11-27T14:59:00.000Z'), // 23:59 JST 27th
        row('day-after', '2026-11-27T15:00:00.000Z'), // 00:00 JST 28th
      ],
      NOON_JST,
    );
    expect(days.map((d) => d.dateKey)).toEqual(['2026-11-26', '2026-11-27']);
    expect(days.map((d) => d.offset)).toEqual([0, 1]);
    expect(ids(days[0]!)).toEqual(['today-evening']);
    expect(ids(days[1]!)).toEqual(['after-midnight', 'tomorrow-late']);
  });

  it('takes today from the Japan date at render time, across midnight', () => {
    const justBefore = Date.parse('2026-11-26T14:59:00.000Z'); // 23:59 JST 26th
    const justAfter = Date.parse('2026-11-26T15:00:00.000Z'); // 00:00 JST 27th
    expect(buildScheduleTimetable([], justBefore).map((d) => d.dateKey)).toEqual(['2026-11-26', '2026-11-27']);
    expect(buildScheduleTimetable([], justAfter).map((d) => d.dateKey)).toEqual(['2026-11-27', '2026-11-28']);
  });

  it('sorts each day by start time then id, and lists an id once', () => {
    const days = buildScheduleTimetable(
      [
        row('b', '2026-11-26T12:00:00.000Z'),
        row('c', '2026-11-26T10:00:00.000Z'),
        row('a', '2026-11-26T12:00:00.000Z'),
        row('c', '2026-11-26T11:00:00.000Z'),
      ],
      NOON_JST,
    );
    expect(ids(days[0]!)).toEqual(['c', 'a', 'b']);
    expect(days[0]!.rows[0]!.scheduledStartAt).toBe('2026-11-26T10:00:00.000Z');
  });

  it('skips rows without a usable start time and rows before today', () => {
    const days = buildScheduleTimetable(
      [
        row('no-time', null),
        row('bad-time', 'not a date'),
        row('yesterday', '2026-11-25T09:00:00.000Z'),
        row('ok', '2026-11-26T09:00:00.000Z'),
      ],
      NOON_JST,
    );
    expect(ids(days[0]!)).toEqual(['ok']);
    expect(ids(days[1]!)).toEqual([]);
  });

  it('always returns both days, empty when nothing is scheduled', () => {
    const days = buildScheduleTimetable([], NOON_JST);
    expect(days).toHaveLength(2);
    expect(days.every((d) => d.rows.length === 0)).toBe(true);
  });

  it('keeps the caller’s row objects', () => {
    const r = { id: 'x', scheduledStartAt: '2026-11-26T09:00:00.000Z', title: 'kept' };
    expect(buildScheduleTimetable([r], NOON_JST)[0]!.rows[0]).toBe(r);
  });
});
