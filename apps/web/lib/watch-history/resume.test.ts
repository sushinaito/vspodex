import { describe, expect, it } from 'vitest';
import { resumePoint } from './queries';

describe('resumePoint', () => {
  it('offers no resume for a stream barely started', () => {
    // A 12-second position is a mis-click or a bounce, not a place to
    // return to. The /history row falls back to a plain watch link.
    expect(resumePoint(12, 3600)).toBeNull();
    expect(resumePoint(0, 3600)).toBeNull();
  });

  it('offers a resume once past the minimum', () => {
    expect(resumePoint(45, 3600)).toBe(45);
    expect(resumePoint(2530, 3600)).toBe(2530);
  });

  it('offers no resume within the tail of the archive', () => {
    // Landing the viewer on the end card is worse than starting over, so a
    // finished stream gets a "watch again" link instead.
    expect(resumePoint(3595, 3600)).toBeNull();
    expect(resumePoint(3600, 3600)).toBeNull();
  });

  it('still resumes when the duration is unknown', () => {
    // Duration is reported by the player and can be missing (a heartbeat that
    // fired before the handshake, or a live stream that later ended). The
    // position is still the best guess we have.
    expect(resumePoint(1200, null)).toBe(1200);
  });

  it('offers no resume for a live stream', () => {
    // Live rows store a null position by design — there is nothing to seek to.
    expect(resumePoint(null, null)).toBeNull();
    expect(resumePoint(null, 3600)).toBeNull();
  });
});
