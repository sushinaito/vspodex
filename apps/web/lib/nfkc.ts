/**
 * NFKC normalisation that cannot throw.
 *
 * Some Android WebViews run without usable ICU data, and there
 * `String.prototype.normalize` throws `TypeError: Internal error. Icu error.`
 * (Sentry JAVASCRIPT-NEXTJS-13, Chrome Mobile WebView 100). Client code that
 * normalises at module load — the game alias table behind the header search —
 * then fails to load at all. Matching text that was not width-folded is a far
 * smaller loss than not rendering, so the input passes through unchanged.
 */
export function nfkc(value: string): string {
  try {
    return value.normalize('NFKC');
  } catch {
    return value;
  }
}
