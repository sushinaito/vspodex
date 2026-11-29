import { describe, it, expect } from 'vitest';
import { resolveYouTubeDailyQuotaLimit, YOUTUBE_DAILY_QUOTA_DEFAULT } from './quota-limit';

describe('resolveYouTubeDailyQuotaLimit', () => {
  it('defaults to the project ceiling when unset or blank', () => {
    expect(resolveYouTubeDailyQuotaLimit(undefined)).toBe(YOUTUBE_DAILY_QUOTA_DEFAULT);
    expect(resolveYouTubeDailyQuotaLimit('')).toBe(YOUTUBE_DAILY_QUOTA_DEFAULT);
    expect(resolveYouTubeDailyQuotaLimit('   ')).toBe(YOUTUBE_DAILY_QUOTA_DEFAULT);
  });

  it('uses the standard project quota until an approved limit is configured', () => {
    expect(YOUTUBE_DAILY_QUOTA_DEFAULT).toBe(10_000);
    expect(resolveYouTubeDailyQuotaLimit('60000units')).toBe(10_000);
  });

  it('honours a valid explicit override', () => {
    expect(resolveYouTubeDailyQuotaLimit('60000')).toBe(60_000);
    expect(resolveYouTubeDailyQuotaLimit('10000')).toBe(10_000);
    expect(resolveYouTubeDailyQuotaLimit('1')).toBe(1);
  });

  it('falls back rather than propagating a value that disables throttling', () => {
    // A NaN limit made every `pct >= threshold` comparison false, i.e. no
    // throttle at all — strictly worse than the default.
    expect(resolveYouTubeDailyQuotaLimit('sixty thousand')).toBe(YOUTUBE_DAILY_QUOTA_DEFAULT);
    expect(resolveYouTubeDailyQuotaLimit('0')).toBe(YOUTUBE_DAILY_QUOTA_DEFAULT);
    expect(resolveYouTubeDailyQuotaLimit('-5')).toBe(YOUTUBE_DAILY_QUOTA_DEFAULT);
  });
});
