import { describe, expect, it } from 'vitest';
import { YouTubeFrameClock } from './youtube-frame-clock';

const server = Date.parse('2026-09-22T12:00:00Z');
describe('bounded database frame mapping', () => {
  it.each([0, 100, 400, 500])('bounds dispatch and expiry for a %ims clock round trip', rtt => {
    const clock = new YouTubeFrameClock();
    expect(clock.observe(server, 1000, 1000 + rtt)).toBe(true);
    const plan = clock.next(1000 + rtt)!;
    // The sample could be anywhere in the network/SQL/commit round trip.
    for (const sampleDelay of [0, rtt]) for (const drift of [-50, 50]) {
      const atDispatch = server + plan.dispatchAt - 1000 - sampleDelay + drift;
      const atExpiry = server + plan.expiresAt - 1000 - sampleDelay + drift;
      expect(atDispatch).toBeGreaterThanOrEqual(plan.frame * 30_000 + 100);
      expect(atDispatch + 250).toBeLessThanOrEqual(plan.frame * 30_000 + 950);
      expect(atExpiry).toBeLessThanOrEqual(plan.frame * 30_000 + 10_000);
    }
  });

  // Render's evening requests enter Cloudflare in Europe: status claims took
  // about 400–430ms at the 2026-10-26 peak, so a 400ms cap failed most probes.
  it('accepts a 500ms round trip and rejects a slower one', () => {
    expect(new YouTubeFrameClock().observe(server, 0, 500)).toBe(true);
    expect(new YouTubeFrameClock().observe(server, 0, 501)).toBe(false);
  });

  it('requires a new sample after uncertainty, excessive age or monotonic rollback', () => {
    const clock = new YouTubeFrameClock();
    expect(clock.next(0)).toBeNull();
    expect(clock.observe(server, 0, 501)).toBe(false);
    expect(clock.next(501)).toBeNull();
    expect(clock.observe(server, 0, 100)).toBe(true);
    expect(clock.next(90_100)).toBeNull();
    expect(clock.next(99)).toBeNull();
    expect(clock.observe(NaN, 0, 100)).toBe(false);
  });

  it('always selects a future frame and never replays a delayed one', () => {
    const clock = new YouTubeFrameClock();
    clock.observe(server, 0, 100);
    const first = clock.next(100)!;
    const resumed = clock.next(first.expiresAt + 1)!;
    expect(resumed.frame).toBeGreaterThan(first.frame);
    expect(resumed.dispatchAt).toBeGreaterThan(first.expiresAt);
  });
  // A slow measurement adds no precision, but must not discard a still-valid
  // earlier sample (2026-10-08: 8 of 13 lost fallback work frames on Render
  // came from one >400ms idle claim dropping the sample before the work frame).
  it('keeps an accepted sample when a later measurement is slow but consistent', () => {
    const clock = new YouTubeFrameClock(), fresh = new YouTubeFrameClock();
    expect(clock.observe(server, 0, 100)).toBe(true);
    fresh.observe(server, 0, 100);
    expect(clock.observe(server + 30_050, 30_000, 30_600)).toBe(false);
    expect(clock.next(30_600)).not.toBeNull();
    expect(clock.next(30_600)).toEqual(fresh.next(30_600));
  });

  it('still ages out a retained sample', () => {
    const clock = new YouTubeFrameClock();
    clock.observe(server, 0, 100);
    clock.observe(server + 30_050, 30_000, 30_600);
    expect(clock.next(90_100)).toBeNull();
  });

  it.each([35_000, 29_000])('clears the sample on an inconsistent stamp (server +%ims)', delta => {
    const clock = new YouTubeFrameClock();
    clock.observe(server, 0, 100);
    expect(clock.observe(server + delta, 30_000, 30_600)).toBe(false);
    expect(clock.next(30_600)).toBeNull();
  });

  it('clears the sample on malformed readings', () => {
    for (const [stamp, sent, received] of [[NaN, 30_000, 30_600], [server + 30_050, 30_000, 29_900]]) {
      const clock = new YouTubeFrameClock();
      clock.observe(server, 0, 100);
      expect(clock.observe(stamp!, sent!, received!)).toBe(false);
      expect(clock.next(30_600)).toBeNull();
    }
  });
});
