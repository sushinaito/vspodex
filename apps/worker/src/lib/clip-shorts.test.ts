import { describe, expect, it } from 'vitest';
import { classifyShort } from './clip-shorts';

describe('classifyShort', () => {
  it('trusts the RSS /shorts/ link above everything', () => {
    // YouTube wrote the link itself; no inference can beat that.
    expect(classifyShort({ isShortLink: true, aspectRatio: 1.78, durationSeconds: 600 })).toBe(true);
  });

  it('classifies by aspect ratio, not duration — the bug this replaces', () => {
    // Real values from our data: 2Ls3a-7KqT8 is 1m52s and vertical. The old
    // `duration <= 60` rule called it a normal video.
    expect(classifyShort({ aspectRatio: 4608 / 8192, durationSeconds: 112 })).toBe(true);
    // ...and a 45s LANDSCAPE clip is not a Short, which the old rule got
    // wrong in the other direction.
    expect(classifyShort({ aspectRatio: 14564 / 8192, durationSeconds: 45 })).toBe(false);
  });

  it('honours YouTube 3-minute ceiling, not the stale 60s one', () => {
    expect(classifyShort({ aspectRatio: 0.56, durationSeconds: 179 })).toBe(true);
    expect(classifyShort({ aspectRatio: 0.56, durationSeconds: 181 })).toBe(false);
  });

  it('returns null when nothing usable is available', () => {
    // The quota-exhausted path: caller must leave the stored value alone
    // rather than default to false and silently unmark real Shorts.
    expect(classifyShort({})).toBeNull();
    expect(classifyShort({ durationSeconds: 30 })).toBeNull();
  });

  it('accepts an explicit non-Short link as a weak negative', () => {
    expect(classifyShort({ isShortLink: false })).toBe(false);
  });
});
