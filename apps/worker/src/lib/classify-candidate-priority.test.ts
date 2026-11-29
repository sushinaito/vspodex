import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RECENT_ENDED_DAYS,
  DEFAULT_BACKLOG_CLASSIFY_DAILY_CAP,
  recentEndedDays,
  backlogClassifyDailyCap,
} from './classify-candidate-priority';

describe('env parsing', () => {
  it('uses defaults when unset', () => {
    expect(recentEndedDays({})).toBe(DEFAULT_RECENT_ENDED_DAYS);
    expect(backlogClassifyDailyCap({})).toBe(DEFAULT_BACKLOG_CLASSIFY_DAILY_CAP);
  });
  it('reads positive integers from env', () => {
    expect(recentEndedDays({ RECENT_ENDED_DAYS: '7' })).toBe(7);
    expect(backlogClassifyDailyCap({ BACKLOG_CLASSIFY_DAILY_CAP: '250' })).toBe(250);
  });
  it('ignores invalid / non-positive values', () => {
    expect(recentEndedDays({ RECENT_ENDED_DAYS: '0' })).toBe(DEFAULT_RECENT_ENDED_DAYS);
    expect(recentEndedDays({ RECENT_ENDED_DAYS: '-3' })).toBe(DEFAULT_RECENT_ENDED_DAYS);
    expect(backlogClassifyDailyCap({ BACKLOG_CLASSIFY_DAILY_CAP: 'abc' })).toBe(DEFAULT_BACKLOG_CLASSIFY_DAILY_CAP);
  });
});
