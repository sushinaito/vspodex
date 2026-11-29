import { describe, expect, it } from 'vitest';
import { decideStreamsPush } from './revalidate';

const FLOOR = 5 * 60_000;
const T0 = 1_000_000_000;

describe('decideStreamsPush', () => {
  it('pushes a visible change immediately, floor or no floor', () => {
    expect(
      decideStreamsPush({ visible: true, covered: true, lastPushAt: T0, now: T0, floorMs: FLOOR }),
    ).toBe(true);
    // Visible wins even if the tick somehow reported no coverage.
    expect(
      decideStreamsPush({ visible: true, covered: false, lastPushAt: T0, now: T0, floorMs: FLOOR }),
    ).toBe(true);
  });

  it('coalesces stats-only coverage inside the floor', () => {
    expect(
      decideStreamsPush({
        visible: false,
        covered: true,
        lastPushAt: T0,
        now: T0 + FLOOR - 1,
        floorMs: FLOOR,
      }),
    ).toBe(false);
  });

  it('lets stats-only coverage through once the floor elapses', () => {
    expect(
      decideStreamsPush({
        visible: false,
        covered: true,
        lastPushAt: T0,
        now: T0 + FLOOR,
        floorMs: FLOOR,
      }),
    ).toBe(true);
  });

  it('never pushes for a tick that covered nothing, however old the last push', () => {
    expect(
      decideStreamsPush({
        visible: false,
        covered: false,
        lastPushAt: 0,
        now: T0,
        floorMs: FLOOR,
      }),
    ).toBe(false);
  });
});
