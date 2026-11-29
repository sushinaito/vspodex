/**
 * Animated live mark for the home "watch together" event row.
 *
 * The glyph's two bars read as eyes, and the animation leans on that: one
 * 24-second timeline cycles blink → glance → hop → beat → tilt, with the
 * mark sitting perfectly still for roughly sixteen of those seconds. That
 * stillness is the point — `.ts-livedot` is already pulsing on the
 * `現正直播` tab immediately below this row, and two marks twitching at
 * each other in peripheral vision is worse than either alone.
 *
 * Pure CSS; styles and the timeline live in globals.css under
 * `.ts-event-live-icon`. Decorative only, so it is hidden from the a11y
 * tree — the row's text carries the meaning.
 *
 * The groups are load-bearing, not tidiness: `__eyes` is what glances and
 * `__body` is what hops and tilts, so the two pairs of gestures can drive
 * separate transforms instead of fighting over one.
 */
export function EventLiveIcon() {
  return (
    <svg
      className="ts-event-live-icon"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      aria-hidden="true"
    >
      <g className="ts-event-live-icon__body">
        <path
          d="M2.5 7V5L4.5 2H21.5V14L16.5 19H11.5L9.5 22H6.5V19H2.5V11.61"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeMiterlimit="10"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <g className="ts-event-live-icon__eyes">
          <path
            className="ts-event-live-icon__eye"
            d="M11 7H9V13H11V7Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeMiterlimit="10"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className="ts-event-live-icon__eye ts-event-live-icon__eye--r"
            d="M16 7H14V13H16V7Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeMiterlimit="10"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </g>
    </svg>
  );
}
