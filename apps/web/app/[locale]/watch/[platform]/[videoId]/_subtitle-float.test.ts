import { describe, expect, it } from 'vitest';
import {
  clampSubtitleFloatPosition,
  resizeSubtitleFloatPosition,
  SUBTITLE_FLOAT_EDGE,
  SUBTITLE_FLOAT_MIN_HEIGHT,
  SUBTITLE_FLOAT_MIN_WIDTH,
} from './_subtitle-float';

const viewport = { width: 1280, height: 720 };

describe('floating subtitle sizing', () => {
  it('keeps the complete panel inside the viewport', () => {
    const result = clampSubtitleFloatPosition(
      { x: -500, yb: 1200, w: 2000, h: 900 },
      viewport,
    );

    expect(result.x).toBe(SUBTITLE_FLOAT_EDGE);
    expect(result.yb).toBe(720 - SUBTITLE_FLOAT_EDGE);
    expect(result.w).toBe(1280 - SUBTITLE_FLOAT_EDGE * 2);
    expect(result.h).toBe(720 - SUBTITLE_FLOAT_EDGE * 2);
    expect(result.x + result.w).toBeLessThanOrEqual(1280 - SUBTITLE_FLOAT_EDGE);
    expect(result.yb - result.h!).toBeGreaterThanOrEqual(SUBTITLE_FLOAT_EDGE);
  });

  it('uses measured auto-height when clamping a panel that was never resized', () => {
    const result = clampSubtitleFloatPosition(
      { x: 30, yb: 100, w: 480 },
      viewport,
      180,
    );

    expect(result.h).toBeUndefined();
    expect(result.yb).toBe(180 + SUBTITLE_FLOAT_EDGE);
  });

  it('resizes both axes, retains the visible top-left, and enforces minimums', () => {
    const start = { x: 100, yb: 300, w: 480, h: 120 };
    const enlarged = resizeSubtitleFloatPosition(start, 80, 60, viewport);
    const shrunken = resizeSubtitleFloatPosition(start, -1000, -1000, viewport);

    expect(enlarged).toMatchObject({ x: 100, yb: 360, w: 560, h: 180 });
    expect(enlarged.yb - enlarged.h!).toBe(start.yb - start.h);
    expect(shrunken.w).toBe(SUBTITLE_FLOAT_MIN_WIDTH);
    expect(shrunken.h).toBe(SUBTITLE_FLOAT_MIN_HEIGHT);
  });
});

it('treats a saved height as a minimum when a later cue grows', () => {
  const result = clampSubtitleFloatPosition({ x: 20, yb: 100, w: 300, h: 84 }, viewport, 260);
  expect(result.h).toBe(84);
  expect(result.yb).toBe(268);
});
