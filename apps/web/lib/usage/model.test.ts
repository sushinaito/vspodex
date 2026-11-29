import { describe, expect, it } from 'vitest';
import { datesEndingOn, emptySnapshot, summarizeUsage, type UsageDay } from './model';
import { eventFlags, usageDay } from './events';
import { PlaybackMeasure } from './playback';
function day(date: string, n: number, partial = false): UsageDay {
  return {
    date,
    accounts: n,
    browsers: 0,
    partial,
    batches: 1,
    features: [{ exposed: n * 2, attempted: n, succeeded: n, failed: 0 }],
  };
}
describe('honest calendar coverage', () => {
  it('uses browser-only days without claiming accounts or repeat-account data', () => {
    const s = {
      ...emptySnapshot('ready', 'production'),
      identityMode: 'browser' as const,
      today: '2026-09-24',
      days: [
        { ...day('2026-09-21', 2), accounts: null, browsers: 2 },
        { ...day('2026-09-22', 0), accounts: null, browsers: 0 },
        { ...day('2026-09-23', 9, true), accounts: null, browsers: 9 },
      ],
    };
    const result = summarizeUsage(s, 7);
    expect(result.completeDays).toBe(2);
    expect(result.averageBrowsers).toBe(1);
    expect(result.averageAccounts).toBeNull();
    expect(result.features[0]?.adoption).toBe(0.5);
    expect(result.features[0]?.repeatRate).toBeNull();
  });
  it('keeps missing days unknown and excludes today / capped days from averages', () => {
    const s = {
      ...emptySnapshot('ready', 'production'),
      today: '2026-09-24',
      days: [day('2026-09-21', 2), day('2026-09-22', 0), day('2026-09-23', 100, true), day('2026-09-24', 99)],
    };
    const result = summarizeUsage(s, 7);
    expect(result.completeDays).toBe(2);
    expect(result.averageAccounts).toBe(1);
    expect(result.days[0]?.accounts).toBeNull();
    expect(result.features[0]?.adoption).toBe(0.5);
    expect(result.features[0]?.repeatRate).toBeNull();
  });
  it('uses Japan midnight and crosses calendar boundaries correctly', () => {
    expect(usageDay(Date.parse('2026-09-23T15:00:00Z'))).toBe('2026-09-24');
    expect(datesEndingOn('2026-03-01', 2)).toEqual(['2026-02-28', '2026-03-01']);
  });
  it('a failed or merely exposed feature does not create meaningful activity', () => {
    expect(eventFlags('notes', 'failed').engaged).toBe(false);
    expect(eventFlags('ai_subtitles', 'exposed').engaged).toBe(false);
    expect(eventFlags('notes', 'succeeded')).toEqual({
      exposed: 2,
      attempted: 2,
      succeeded: 2,
      failed: 0,
      engaged: true,
    });
  });
});
describe('actual playback', () => {
  it('does not count seeks, paused players, hidden samples or long timer gaps', () => {
    const m = new PlaybackMeasure();
    const start = Date.parse('2026-09-24T01:00:00Z');
    m.sample(0, true, start);
    m.sample(5, true, start + 5000);
    m.sample(200, true, start + 10000);
    m.sample(200, false, start + 15000);
    m.sample(205, true, start + 20000);
    m.sample(250, true, start + 65000);
    expect(m.seconds).toBe(5);
    m.sample(255, true, start + 70000);
    expect(m.seconds).toBe(10);
    m.sample(260, true, start + 86400_000);
    expect(m.seconds).toBe(0);
  });
});

it('separates visitor averages from engagement and excludes missing, current and partial visitor days', () => {
  const snapshot={...emptySnapshot('ready','preview'),identityMode:'browser' as const,today:'2026-09-27',days:[
    {...day('2026-09-23',0),accounts:null,browsers:1,visitors:10},
    {...day('2026-09-24',0),accounts:null,browsers:0,visitors:4},
    {...day('2026-09-25',0),accounts:null,browsers:2},
    {...day('2026-09-26',0,true),accounts:null,browsers:1,visitors:100},
    {...day('2026-09-27',0),accounts:null,browsers:5,visitors:200},
  ]};
  const result=summarizeUsage(snapshot,7);
  expect(result.averageVisitors).toBe(7);
  expect(result.completeVisitorDays).toBe(2);
  expect(result.averageBrowsers).toBe(1);
  expect(result.days[0]?.visitors).toBeNull();
});
