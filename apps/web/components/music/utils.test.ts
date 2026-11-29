import { describe, expect, it } from 'vitest';
import { normalizeMusicDurationSeconds } from './utils';

describe('normalizeMusicDurationSeconds', () => {
  it('rejects null, undefined, non-finite, and non-positive durations', () => {
    expect(normalizeMusicDurationSeconds(null)).toBeNull();
    expect(normalizeMusicDurationSeconds(undefined)).toBeNull();
    expect(normalizeMusicDurationSeconds(0)).toBeNull();
    expect(normalizeMusicDurationSeconds(-5)).toBeNull();
    expect(normalizeMusicDurationSeconds(Number.NaN)).toBeNull();
    expect(normalizeMusicDurationSeconds(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('floors fractional durations down to whole seconds', () => {
    expect(normalizeMusicDurationSeconds(12.7)).toBe(12);
    expect(normalizeMusicDurationSeconds(60)).toBe(60);
  });
});
