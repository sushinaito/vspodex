import { describe, expect, it } from 'vitest';
import { decodeRouteParam } from './route-params';

describe('decodeRouteParam', () => {
  const SCHEDULE_ID =
    'schedule:eyJzZWdtZW50SUQiOiJkMTlhMGQ5MC04NjZjLTQ3MDItYjQ2Yy0xZjlkMDIyNjQ2MGMiLCJpc29ZZWFyIjoyMDI2LCJpc29XZWVrIjozMX0=';

  it('decodes the Twitch schedule id the page component receives raw', () => {
    expect(decodeRouteParam(encodeURIComponent(SCHEDULE_ID))).toBe(SCHEDULE_ID);
  });

  // The whole point of the helper: metadata and the page get different forms
  // of the same segment, and both must land on the same lookup key.
  it('is idempotent, so an already-decoded id passes through unchanged', () => {
    expect(decodeRouteParam(SCHEDULE_ID)).toBe(SCHEDULE_ID);
  });

  it('leaves URL-safe ids untouched', () => {
    expect(decodeRouteParam('VRvto8Fx2HQ')).toBe('VRvto8Fx2HQ');
    expect(decodeRouteParam('2832695737')).toBe('2832695737');
    expect(decodeRouteParam('a_b-c')).toBe('a_b-c');
  });

  it('keeps the raw value when the escape sequence is malformed', () => {
    // A hand-typed URL should 404 on a missing row, not 500 on a URIError.
    expect(decodeRouteParam('%zz')).toBe('%zz');
    expect(decodeRouteParam('100%')).toBe('100%');
  });

  it('decodes multibyte segments', () => {
    expect(decodeRouteParam('%E9%9B%91%E8%AB%87')).toBe('雑談');
  });
});
