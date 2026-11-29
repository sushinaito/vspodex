import { describe, expect, it } from 'vitest';
import { formatLocalTime, SSR_TIME_ZONE } from './local-time';

// 12:00Z = 21:00 JST on the same day.
const noonUtc = new Date('2026-09-02T12:00:00Z');

describe('formatLocalTime (server fallback)', () => {
  it('renders the SSR fallback in Asia/Tokyo', () => {
    expect(formatLocalTime(noonUtc, 'time', 'en', SSR_TIME_ZONE)).toMatch(/9:00/);
    expect(formatLocalTime(noonUtc, 'time', 'ja', SSR_TIME_ZONE)).toMatch(/21:00/);
  });

  it('keeps the calendar day of the fallback zone', () => {
    // 16:00Z on Sep 2 is already Sep 3 in Tokyo.
    const late = new Date('2026-09-02T16:00:00Z');
    expect(formatLocalTime(late, 'datetime', 'en', SSR_TIME_ZONE)).toMatch(/Sep\s*3/);
  });

  it('adds the year only when it differs from the current one', () => {
    const thisYear = new Date().getFullYear();
    const sameYear = new Date(`${thisYear}-06-01T12:00:00Z`);
    expect(formatLocalTime(sameYear, 'datetime', 'en', SSR_TIME_ZONE)).not.toMatch(String(thisYear));
    expect(formatLocalTime(new Date('2001-06-01T12:00:00Z'), 'datetime', 'en', SSR_TIME_ZONE)).toMatch(
      '2001',
    );
  });
});
