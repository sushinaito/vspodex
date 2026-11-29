/**
 * Display helpers for the /songs pages. Releases are Japanese, so their day is
 * the Japan calendar day: a 00:00-08:59 JST premiere is still "that day" for
 * every viewer, matching how /updates dates its releases.
 */

const JST = 'Asia/Tokyo';

/** Localized release date, e.g. "Oct 14, 2026" / "2026年10月14日". */
export function formatSongReleaseDate(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: JST,
  }).format(date);
}

/** Japan-day `YYYY-MM-DD`, for `<time dateTime>` and structured data. */
export function songReleaseDateIso(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: JST,
  }).format(date);
}

/** "ja" → "Japanese" / "日本語"; falls back to the upper-cased code. */
export function songLanguageName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}
