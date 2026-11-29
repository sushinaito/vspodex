import { describe, expect, it } from 'vitest';
import { musicActionErrorKey } from './action-errors';

describe('musicActionErrorKey', () => {
  it('maps each server code to its translation key', () => {
    expect(musicActionErrorKey('NOT_SIGNED_IN')).toBe('music.errorSignedOut');
    expect(musicActionErrorKey('INVALID_INPUT')).toBe('music.errorInvalid');
    expect(musicActionErrorKey('TRACK_UNAVAILABLE')).toBe('music.errorTrackUnavailable');
    expect(musicActionErrorKey('UNAVAILABLE')).toBe('music.errorUnavailable');
  });

  it('never surfaces raw server text', () => {
    expect(musicActionErrorKey('Music tables are not migrated yet.')).toBe('music.errorUnavailable');
    expect(musicActionErrorKey('toString')).toBe('music.errorUnavailable');
  });
});
