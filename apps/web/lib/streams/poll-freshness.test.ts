import { describe, expect, it } from 'vitest';
import { summarizePollFreshness } from './poll-freshness';

describe('summarizePollFreshness', () => {
  it('detects an overdue channel even when another channel was updated recently', () => {
    const now = new Date('2026-07-24T12:00:00.000Z');
    const result = summarizePollFreshness(
      [
        {
          lastSuccessfulPollAt: new Date('2026-07-24T11:59:00.000Z'),
          pollIntervalSeconds: 60,
        },
        {
          lastSuccessfulPollAt: new Date('2026-07-24T11:05:00.000Z'),
          pollIntervalSeconds: 1_800,
        },
      ],
      now,
      10 * 60 * 1_000,
    );

    expect(result).toEqual({
      oldestOverdue: new Date('2026-07-24T11:05:00.000Z'),
      ageMs: 55 * 60 * 1_000,
      overdueCount: 1,
      totalCount: 2,
      neverPolledCount: 0,
    });
  });

  it('allows each channel its configured cadence plus the staleness grace', () => {
    const now = new Date('2026-07-24T12:00:00.000Z');
    const result = summarizePollFreshness(
      [
        {
          lastSuccessfulPollAt: new Date('2026-07-24T11:21:00.000Z'),
          pollIntervalSeconds: 1_800,
        },
      ],
      now,
      10 * 60 * 1_000,
    );

    expect(result.overdueCount).toBe(0);
    expect(result.ageMs).toBeNull();
  });

  it('tracks never-polled links separately without counting them as overdue', () => {
    const now = new Date('2026-07-24T12:00:00.000Z');
    const result = summarizePollFreshness(
      [
        { lastSuccessfulPollAt: null, pollIntervalSeconds: 60 },
        {
          lastSuccessfulPollAt: new Date('2026-07-24T11:05:00.000Z'),
          pollIntervalSeconds: 60,
        },
      ],
      now,
      10 * 60 * 1_000,
    );

    expect(result.overdueCount).toBe(1);
    expect(result.neverPolledCount).toBe(1);
    expect(result.oldestOverdue).toEqual(new Date('2026-07-24T11:05:00.000Z'));

    const neverPolledOnly = summarizePollFreshness(
      [{ lastSuccessfulPollAt: null, pollIntervalSeconds: 60 }],
      now,
      10 * 60 * 1_000,
    );

    expect(neverPolledOnly.overdueCount).toBe(0);
    expect(neverPolledOnly.neverPolledCount).toBe(1);
    expect(neverPolledOnly.ageMs).toBeNull();
  });
});
