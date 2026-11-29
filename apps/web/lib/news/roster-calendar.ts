/** A roster channel's calendar fields (`channel.accent_color`, `birthday`, `debut_date`). */
export interface RosterMember {
  slug: string;
  name: { ja: string; en: string };
  color: string | null;
  avatar: string | null;
  /** MM-DD, year-agnostic. */
  birthday: string | null;
  /** YYYY-MM-DD. */
  debutDate: string | null;
}

export interface RosterMoment {
  type: 'birthday' | 'anniversary';
  /** JST midnight of the day. */
  at: string;
  members: RosterMember[];
  /** Years since debut, for anniversaries. */
  years: number | null;
}

const JST = 9 * 3_600_000;
const MMDD = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

/**
 * From today (JST) through the same date next month, that whole day included:
 * the schedule's window. A date the next month lacks (Jan 31) ends on that
 * month's last day. `last` is the final day's JST midnight (for display);
 * `end` is the midnight after it (exclusive, for filtering).
 */
export function scheduleWindow(now: Date): { start: number; last: number; end: number } {
  const local = new Date(now.getTime() + JST);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const next = new Date(Date.UTC(y, m + 1, 1));
  const lastDay = Math.min(d, daysIn(next.getUTCFullYear(), next.getUTCMonth()));
  const last = Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), lastDay) - JST;
  return { start: Date.UTC(y, m, d) - JST, last, end: last + 86_400_000 };
}

/** The JST midnight of month-day `mmdd` in `year`; a leap-day birthday falls on Feb 28 otherwise. */
function onYear(year: number, mmdd: string): string | null {
  const month = Number(mmdd.slice(0, 2)) - 1;
  let day = Number(mmdd.slice(3));
  if (month === 1 && day === 29 && daysIn(year, 1) === 28) day = 28;
  if (day > daysIn(year, month)) return null;
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00+09:00`;
}

/**
 * Birthdays and debut anniversaries inside the schedule window. Members who
 * share the day and the occasion (the Kaga sisters' joint debut) are one entry.
 */
export function rosterMoments(roster: RosterMember[], now: Date): RosterMoment[] {
  const { start, end } = scheduleWindow(now);
  const year = new Date(start + JST).getUTCFullYear();
  const byKey = new Map<string, RosterMoment>();
  const add = (type: RosterMoment['type'], mmdd: string, member: RosterMember, debutYear: number | null) => {
    if (!MMDD.test(mmdd)) return;
    for (const y of [year, year + 1]) {
      const at = onYear(y, mmdd);
      if (!at) continue;
      const ms = Date.parse(at);
      if (!(ms >= start && ms < end)) continue;
      const years = debutYear === null ? null : y - debutYear;
      if (type === 'anniversary' && (years === null || years < 1)) continue;
      const key = `${type}|${at}|${years ?? ''}`;
      const entry = byKey.get(key) ?? { type, at, members: [], years };
      entry.members.push(member);
      byKey.set(key, entry);
    }
  };
  for (const member of roster) {
    if (member.birthday) add('birthday', member.birthday, member, null);
    const debut = member.debutDate?.match(/^(\d{4})-(\d{2}-\d{2})$/);
    // A debut date must exist in its own year (no 2020-02-30).
    if (debut && onYear(Number(debut[1]), debut[2]!) === `${member.debutDate}T00:00:00+09:00`) {
      add('anniversary', debut[2]!, member, Number(debut[1]));
    }
  }
  return [...byKey.values()].sort((a, b) => a.at.localeCompare(b.at) || a.type.localeCompare(b.type));
}

/** English ordinal for anniversaries: 1st, 2nd, 3rd, 4th … 11th, 12th, 13th, 21st. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}
