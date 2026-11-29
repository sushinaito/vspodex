export interface SubtitleFloatPosition {
  /** Viewport X of the panel's left edge. */
  x: number;
  /** Viewport Y of the panel's bottom edge. */
  yb: number;
  w: number;
  /** Viewer-selected minimum height. Content can grow beyond it. */
  h?: number;
}

export interface SubtitleFloatViewport {
  width: number;
  height: number;
}

export const SUBTITLE_FLOAT_EDGE = 8;
export const SUBTITLE_FLOAT_MIN_WIDTH = 220;
export const SUBTITLE_FLOAT_MIN_HEIGHT = 84;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Keep the complete panel inside the laid-out viewport. `measuredHeight` is
 * used while height is still content-driven, so a long wrapped cue cannot be
 * parked above the top edge merely because `h` has not been stored yet.
 */
export function clampSubtitleFloatPosition(
  position: SubtitleFloatPosition,
  viewport: SubtitleFloatViewport,
  measuredHeight?: number,
): SubtitleFloatPosition {
  const viewportWidth = finiteOr(viewport.width, 0);
  const viewportHeight = finiteOr(viewport.height, 0);

  if (viewportWidth < 100 || viewportHeight < 100) {
    // Embedded panes can briefly report a zero viewport during load. Do not
    // collapse a saved preference against that transient measurement.
    return {
      x: finiteOr(position.x, SUBTITLE_FLOAT_EDGE),
      yb: Math.max(finiteOr(position.yb, 56), 56),
      w: Math.max(finiteOr(position.w, 480), SUBTITLE_FLOAT_MIN_WIDTH),
      ...(position.h == null
        ? {}
        : { h: Math.max(finiteOr(position.h, SUBTITLE_FLOAT_MIN_HEIGHT), SUBTITLE_FLOAT_MIN_HEIGHT) }),
    };
  }

  const availableWidth = Math.max(1, viewportWidth - SUBTITLE_FLOAT_EDGE * 2);
  const availableHeight = Math.max(1, viewportHeight - SUBTITLE_FLOAT_EDGE * 2);
  const minWidth = Math.min(SUBTITLE_FLOAT_MIN_WIDTH, availableWidth);
  const minHeight = Math.min(SUBTITLE_FLOAT_MIN_HEIGHT, availableHeight);
  const width = clamp(finiteOr(position.w, 480), minWidth, availableWidth);
  const explicitHeight =
    position.h == null
      ? undefined
      : clamp(finiteOr(position.h, minHeight), minHeight, availableHeight);
  const effectiveHeight = clamp(
    Math.max(explicitHeight ?? minHeight, finiteOr(measuredHeight ?? minHeight, minHeight)),
    minHeight,
    availableHeight,
  );
  const maxX = Math.max(SUBTITLE_FLOAT_EDGE, viewportWidth - SUBTITLE_FLOAT_EDGE - width);

  return {
    x: clamp(finiteOr(position.x, SUBTITLE_FLOAT_EDGE), SUBTITLE_FLOAT_EDGE, maxX),
    yb: clamp(
      finiteOr(position.yb, viewportHeight - SUBTITLE_FLOAT_EDGE),
      SUBTITLE_FLOAT_EDGE + effectiveHeight,
      viewportHeight - SUBTITLE_FLOAT_EDGE,
    ),
    w: width,
    ...(explicitHeight == null ? {} : { h: explicitHeight }),
  };
}

/**
 * Resize from the visible bottom-right corner while keeping the visible
 * top-left corner still. The panel itself remains bottom-anchored so cue
 * growth can continue upward when the viewer has never set an explicit
 * height.
 */
export function resizeSubtitleFloatPosition(
  start: Required<SubtitleFloatPosition>,
  deltaX: number,
  deltaY: number,
  viewport: SubtitleFloatViewport,
): SubtitleFloatPosition {
  const availableWidth = Math.max(1, viewport.width - SUBTITLE_FLOAT_EDGE * 2);
  const availableHeight = Math.max(1, viewport.height - SUBTITLE_FLOAT_EDGE * 2);
  const minWidth = Math.min(SUBTITLE_FLOAT_MIN_WIDTH, availableWidth);
  const minHeight = Math.min(SUBTITLE_FLOAT_MIN_HEIGHT, availableHeight);
  const width = clamp(start.w + finiteOr(deltaX, 0), minWidth, availableWidth);
  const height = clamp(start.h + finiteOr(deltaY, 0), minHeight, availableHeight);
  const visualTop = start.yb - start.h;

  return clampSubtitleFloatPosition(
    {
      x: start.x,
      yb: visualTop + height,
      w: width,
      h: height,
    },
    viewport,
    height,
  );
}
