/**
 * Today's and tomorrow's schedule, grouped by Japan date.
 *
 * VSPO! announces its schedule in Japan time and the searches that land on
 * the upcoming tab (ぶいすぽ 配信予定) mean "who streams today, and when". The
 * grouping is therefore by Asia/Tokyo date, never by the server's or the
 * viewer's zone: a 15:30Z start is 00:30 on the next JST day and belongs
 * under that day's heading. JST has no daylight saving, so "tomorrow" is
 * simply the JST date 24 hours later.
 *
 * Pure: the caller passes the render clock, and the rows it already loaded.
 */

export const TIMETABLE_TIME_ZONE = 'Asia/Tokyo';
const DAY_MS = 86_400_000;

const dateKeyFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMETABLE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMETABLE_TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** `YYYY-MM-DD` of the instant in Japan. */
export function jstDateKey(ms: number): string {
  return dateKeyFormat.format(ms);
}

/** 24-hour `HH:MM` of the instant in Japan. */
export function formatJstTime(iso: string): string {
  return timeFormat.format(Date.parse(iso));
}

export interface TimetableDay<T> {
  /** Japan date, `YYYY-MM-DD`. */
  dateKey: string;
  /** 0 = today, 1 = tomorrow. */
  offset: number;
  rows: T[];
}

/**
 * Split rows into today and tomorrow (Japan dates at `nowMs`), each sorted by
 * start time then id. Every day is returned, empty or not, so the page can
 * say "nothing scheduled yet" rather than silently show one day. Rows with no
 * usable start, or outside the two days, are left out; an id is listed once.
 */
export function buildScheduleTimetable<T extends { id: string; scheduledStartAt: string | null }>(
  rows: readonly T[],
  nowMs: number,
  days = 2,
): TimetableDay<T>[] {
  const out: TimetableDay<T>[] = [];
  const byKey = new Map<string, { day: TimetableDay<T>; starts: Map<T, number> }>();
  for (let offset = 0; offset < days; offset++) {
    const day: TimetableDay<T> = { dateKey: jstDateKey(nowMs + offset * DAY_MS), offset, rows: [] };
    out.push(day);
    byKey.set(day.dateKey, { day, starts: new Map() });
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id) || row.scheduledStartAt == null) continue;
    const start = Date.parse(row.scheduledStartAt);
    if (!Number.isFinite(start)) continue;
    const slot = byKey.get(jstDateKey(start));
    if (!slot) continue;
    seen.add(row.id);
    slot.day.rows.push(row);
    slot.starts.set(row, start);
  }
  for (const { day, starts } of byKey.values()) {
    day.rows.sort((a, b) => starts.get(a)! - starts.get(b)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return out;
}
