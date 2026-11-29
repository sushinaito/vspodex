import { describe, it, expect } from 'vitest';
import { youtubeQuotaDay } from './quota-day';

describe('youtubeQuotaDay', () => {
  it('returns a zero-padded YYYY-MM-DD', () => {
    expect(youtubeQuotaDay(new Date('2026-01-05T20:00:00Z'))).toBe('2026-01-05');
  });

  // The bug this module exists for: between UTC midnight and the Pacific
  // reset, the UTC date has already advanced but Google is still billing the
  // previous day. Reading `current_date` there is what made the worker throttle
  // on ~9k units Google had already discarded.
  it('still reports the previous day during the 00:00-07:00 UTC window (PDT)', () => {
    expect(youtubeQuotaDay(new Date('2026-07-30T03:00:00Z'))).toBe('2026-07-29');
    expect(youtubeQuotaDay(new Date('2026-07-30T06:59:59Z'))).toBe('2026-07-29');
  });

  it('rolls over at 07:00 UTC under PDT', () => {
    expect(youtubeQuotaDay(new Date('2026-07-30T07:00:00Z'))).toBe('2026-07-30');
    expect(youtubeQuotaDay(new Date('2026-07-30T13:17:00Z'))).toBe('2026-07-30');
  });

  // Standard time is an hour later — the reason this is a tz lookup and not a
  // hardcoded -7h offset.
  it('rolls over at 08:00 UTC under PST', () => {
    expect(youtubeQuotaDay(new Date('2026-01-15T07:59:59Z'))).toBe('2026-01-14');
    expect(youtubeQuotaDay(new Date('2026-01-15T08:00:00Z'))).toBe('2026-01-15');
  });

  it('defaults to now', () => {
    expect(youtubeQuotaDay()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
