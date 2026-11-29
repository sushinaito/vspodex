/**
 * Tiny animated dot-matrix "working" indicator for the subtitle pipeline
 * pills (stream cards and the watch-page rail). A 3×3 grid of dots blinking
 * in a staggered shuffle — pure CSS animation, styles in globals.css under
 * `.ts-subs-working`. Decorative only, so it is hidden from the a11y tree;
 * the pill text carries the meaning.
 */
export function SubtitleWorkingIcon() {
  return (
    <svg
      className="ts-subs-working"
      viewBox="0 0 12 12"
      width="12"
      height="12"
      aria-hidden="true"
    >
      {[0, 4, 8].flatMap((y) =>
        [0, 4, 8].map((x) => (
          <rect key={`${x}-${y}`} x={x + 0.75} y={y + 0.75} width="2.5" height="2.5" rx="0.6" />
        )),
      )}
    </svg>
  );
}
