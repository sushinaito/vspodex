/**
 * The freshness rules in notificationKindForTransition are the entire spam
 * defence for the Discord outbox — everything downstream just delivers what
 * this function admitted. A bad boundary here is only visible in production
 * as a channel full of week-old streams, so the edges get tested directly.
 */
import { describe, expect, it } from 'vitest';
import { notificationKindForTransition } from './ingest';

const NOW = new Date('2026-08-21T12:00:00.000Z');
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);
const minutesAhead = (n: number) => new Date(NOW.getTime() + n * 60_000);

describe('live announcements', () => {
  it('announces a stream that just started', () => {
    expect(
      notificationKindForTransition({
        fromStatus: 'scheduled',
        toStatus: 'live',
        actualStartAt: minutesAgo(2),
        scheduledStartAt: minutesAgo(5),
        now: NOW,
      }),
    ).toBe('live');
  });

  it('announces a first-sighting live stream with no prior scheduled row', () => {
    // ~4.1/day of real transitions are null -> live (Twitch mostly, which has
    // no scheduled state at all).
    expect(
      notificationKindForTransition({
        fromStatus: null,
        toStatus: 'live',
        actualStartAt: minutesAgo(1),
        scheduledStartAt: null,
        now: NOW,
      }),
    ).toBe('live');
  });

  it('still announces at the slowest honest detection lag', () => {
    // Twitch p90 is 313s. Anything inside the 30-minute window must pass or
    // real streams go unannounced.
    expect(
      notificationKindForTransition({
        fromStatus: null,
        toStatus: 'live',
        actualStartAt: minutesAgo(29),
        scheduledStartAt: null,
        now: NOW,
      }),
    ).toBe('live');
  });

  it('stays quiet about a stream that started hours ago', () => {
    // This is the backfill-archives case: applyChannelSnapshot re-walks
    // historical broadcasts and emits null -> live for every one of them.
    expect(
      notificationKindForTransition({
        fromStatus: null,
        toStatus: 'live',
        actualStartAt: minutesAgo(31),
        scheduledStartAt: null,
        now: NOW,
      }),
    ).toBeNull();
  });

  it('stays quiet when the start time is unknown', () => {
    expect(
      notificationKindForTransition({
        fromStatus: 'scheduled',
        toStatus: 'live',
        actualStartAt: null,
        scheduledStartAt: minutesAgo(5),
        now: NOW,
      }),
    ).toBeNull();
  });

  it('stays quiet when the start time is in the future', () => {
    // Clock skew or a misread upstream field is not evidence of freshness.
    expect(
      notificationKindForTransition({
        fromStatus: 'scheduled',
        toStatus: 'live',
        actualStartAt: minutesAhead(5),
        scheduledStartAt: null,
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe('scheduled announcements', () => {
  it('announces a newly created upcoming slot', () => {
    expect(
      notificationKindForTransition({
        fromStatus: null,
        toStatus: 'scheduled',
        actualStartAt: null,
        scheduledStartAt: minutesAhead(180),
        now: NOW,
      }),
    ).toBe('scheduled');
  });

  it('ignores a live stream reverting to scheduled', () => {
    // YouTube reopens the waiting room on some stream restarts; that is not a
    // new slot and must not re-announce.
    expect(
      notificationKindForTransition({
        fromStatus: 'live',
        toStatus: 'scheduled',
        actualStartAt: minutesAgo(60),
        scheduledStartAt: minutesAhead(30),
        now: NOW,
      }),
    ).toBeNull();
  });

  it('ignores a slot already in the past', () => {
    expect(
      notificationKindForTransition({
        fromStatus: null,
        toStatus: 'scheduled',
        actualStartAt: null,
        scheduledStartAt: minutesAgo(1),
        now: NOW,
      }),
    ).toBeNull();
  });

  it('ignores a scheduled row with no start time', () => {
    expect(
      notificationKindForTransition({
        fromStatus: null,
        toStatus: 'scheduled',
        actualStartAt: null,
        scheduledStartAt: null,
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe('transitions we never announce', () => {
  it('says nothing when a stream ends', () => {
    // 22.8/day of transitions are live -> ended; each one reaching the outbox
    // would roughly double the channel's traffic for no signal.
    for (const fromStatus of ['live', 'scheduled', null] as const) {
      expect(
        notificationKindForTransition({
          fromStatus,
          toStatus: 'ended',
          actualStartAt: minutesAgo(90),
          scheduledStartAt: minutesAgo(95),
          now: NOW,
        }),
      ).toBeNull();
    }
  });
});
