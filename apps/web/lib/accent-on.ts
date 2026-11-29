/**
 * Picks the foreground colour for text and icons painted ON a `--ts-accent`
 * fill.
 *
 * Why this exists: `--ts-accent` is user-chosen (welcome flow / appearance
 * settings) originally defaulted to 花芽すみれ's light steel blue `#b0c4de`, whose
 * relative luminance is 0.540. Every rule that filled with the accent also
 * hardcoded `color: #fff`, which measures **1.78:1** against that default —
 * far under the 4.5:1 WCAG AA floor, in both themes, on the LIVE badge, the
 * primary button, the mobile nav count and ~20 other controls. The mirror
 * problem was already solved for accent-coloured TEXT (`--ts-accent-text`
 * darkens the accent so it clears AA on white cards); nothing guarded white
 * text sitting on top of the accent.
 *
 * Black and white are the only two candidates because they are the only pair
 * whose crossover is guaranteed to clear AA: contrast-with-white equals
 * contrast-with-black at L = 0.1791, where both measure 4.58:1. Picking the
 * better of the two at that threshold therefore never drops below 4.58:1 for
 * *any* accent the user can choose — including ones we have never seen.
 *
 * Kept dependency-free and theme-independent on purpose. The accent is the
 * same colour in light and dark, so its readable foreground is too; this must
 * never be redefined under `[data-theme]`.
 *
 * The pre-paint script in `components/theme-script.tsx` carries its own
 * minified copy of this maths — it runs before any bundle exists and must not
 * import. `accent-on.test.ts` pins the two implementations to the same
 * answers; change one and you must change the other.
 */

/**
 * The only accent shape the site stores or paints: six-digit `#rrggbb`. Every
 * writer (settings, onboarding, the profile schema) and the welcome picker's
 * channel-colour guard test against this one constant.
 */
export const ACCENT_HEX = /^#[0-9a-fA-F]{6}$/;

/** Foreground for a light accent. */
export const ACCENT_ON_DARK = '#000000';
/** Foreground for a dark accent. */
export const ACCENT_ON_LIGHT = '#ffffff';

/**
 * Relative luminance at which white and black give identical contrast.
 * Solving 1.05 / (L + 0.05) = (L + 0.05) / 0.05 gives (L + 0.05)² = 0.0525,
 * so L = sqrt(0.0525) - 0.05. Both sides measure 4.5826:1 there.
 */
export const ACCENT_LUMINANCE_THRESHOLD = 0.17912878474779198;

function channelToLinear(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * WCAG 2.x relative luminance of a `#rrggbb` colour, or `null` if the input
 * isn't one. Shorthand `#rgb` is deliberately not accepted: the accent cookie
 * and both pickers only ever produce six-digit hex, so anything else is a bug
 * we would rather see fall back than silently mis-colour.
 */
export function accentLuminance(hex: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return (
    0.2126 * channelToLinear((n >> 16) & 0xff) +
    0.7152 * channelToLinear((n >> 8) & 0xff) +
    0.0722 * channelToLinear(n & 0xff)
  );
}

/**
 * The readable foreground for `hex` used as a background fill. Falls back to
 * the light-accent answer for unparseable input, matching the `:root` default
 * in `globals.css` — a wrong-but-legible black is a better failure than a
 * missing custom property.
 */
export function accentOn(hex: string): string {
  const l = accentLuminance(hex);
  if (l == null) return ACCENT_ON_DARK;
  return l > ACCENT_LUMINANCE_THRESHOLD ? ACCENT_ON_DARK : ACCENT_ON_LIGHT;
}

/**
 * Contrast ratio between two `#rrggbb` colours, or `null` if either is
 * unparseable. Only used by the tests, but lives here so the threshold above
 * and the ratio that justifies it cannot drift apart.
 */
export function contrastRatio(a: string, b: string): number | null {
  const la = accentLuminance(a);
  const lb = accentLuminance(b);
  if (la == null || lb == null) return null;
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}
