/**
 * `H:MM:SS` (or `M:SS` under an hour) for a second count — the one player
 * timecode format the whole app renders: chapter marks, note stamps, resume
 * prompts, chat-highlight offsets, clip and archive durations.
 *
 * Negative and fractional inputs are clamped/floored rather than rendered,
 * since every caller's source is a player position or a stored duration.
 */
export function formatTimecode(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// `unstable_cache` JSON-serializes the wrapped function's return value, so
// `Date` fields come back as strings on a cache hit but as real Dates on a
// miss. Callers that always do `?.toISOString()` crash on hits because `?.`
// only short-circuits null/undefined. Use this at the serialization boundary.
export function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  return typeof v === 'string' ? v : v.toISOString();
}

export function formatViewerCount(n: number, locale = 'en'): string {
  try {
    if (n >= 10000) {
      return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
    }
    return new Intl.NumberFormat(locale).format(n);
  } catch {
    return String(n);
  }
}

/**
 * Grouped, un-abbreviated count — "14,400" where {@link formatViewerCount}
 * gives "14.4K"/"1.4萬". For the places with room for the exact audience size
 * (console hero metrics, the watch-page viewer pill); feed cards stay compact.
 */
export function formatViewerCountFull(n: number, locale = 'en'): string {
  try {
    return new Intl.NumberFormat(locale).format(n);
  } catch {
    return String(n);
  }
}

/** Canonical 8-4-4-4-12 UUID check for route params and client-supplied ids. */
export function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}
