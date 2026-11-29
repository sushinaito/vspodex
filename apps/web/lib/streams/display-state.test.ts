import { describe, expect, it } from 'vitest';
import { deriveStreamDisplayState, streamsTabFor } from './display-state';

const NOW = Date.parse('2026-05-09T12:00:00.000Z');

describe('deriveStreamDisplayState', () => {
  it('lets canonical live and ended states take precedence over schedule fields', () => {
    expect(
      deriveStreamDisplayState({
        status: 'live',
        scheduledStartAt: '2026-05-10T12:00:00.000Z',
        actualStartAt: null,
      }, NOW),
    ).toBe('live');
    expect(
      deriveStreamDisplayState({
        status: 'ended',
        scheduledStartAt: '2026-05-09T12:00:00.000Z',
        actualStartAt: '2026-05-09T12:00:00.000Z',
      }, NOW),
    ).toBe('ended');
  });

  it('keeps scheduled streams scheduled when the start time is missing or invalid', () => {
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: null,
        actualStartAt: null,
      }, NOW),
    ).toBe('scheduled');
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: 'not-a-date',
        actualStartAt: null,
      }, NOW),
    ).toBe('scheduled');
  });

  it('marks streams as starting soon inside the inclusive five-minute lead window', () => {
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: new Date(NOW + 5 * 60 * 1000 + 1),
        actualStartAt: null,
      }, NOW),
    ).toBe('scheduled');
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: new Date(NOW + 5 * 60 * 1000),
        actualStartAt: null,
      }, NOW),
    ).toBe('starting-soon');
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: new Date(NOW),
        actualStartAt: null,
      }, NOW),
    ).toBe('starting-soon');
  });

  it('marks recently missed scheduled starts as waiting for the streamer', () => {
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: new Date(NOW - 1),
        actualStartAt: null,
      }, NOW),
    ).toBe('waiting');
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: new Date(NOW - 90 * 60 * 1000),
        actualStartAt: null,
      }, NOW),
    ).toBe('waiting');
  });

  it('falls back to scheduled after the waiting grace period expires', () => {
    expect(
      deriveStreamDisplayState({
        status: 'scheduled',
        scheduledStartAt: new Date(NOW - 90 * 60 * 1000 - 1),
        actualStartAt: null,
      }, NOW),
    ).toBe('scheduled');
  });
});

describe('streamsTabFor', () => {
  it('sends live cards to Live, scheduled ones to Upcoming and ended ones to Past', () => {
    expect(streamsTabFor('live')).toBe('live');
    expect(streamsTabFor('scheduled')).toBe('upcoming');
    expect(streamsTabFor('starting-soon')).toBe('upcoming');
    expect(streamsTabFor('waiting')).toBe('upcoming');
    expect(streamsTabFor('ended')).toBeNull();
  });
});
