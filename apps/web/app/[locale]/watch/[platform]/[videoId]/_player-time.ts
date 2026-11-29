/**
 * Tiny module-level registry that lets non-player components (the notes
 * panel) read the current playback time without prop-drilling through the
 * RSC boundary. The keyboard-enabled YT player publishes a getter on mount
 * and clears it on unmount; readers fall back to `null` when no player is
 * mounted (multi-view secondary tiles, Twitch, ended-twitch fallback) or
 * the YT IFrame API handshake hasn't completed yet.
 *
 * Single-publisher by design: the keyboard player owns the primary tile,
 * and that's the only player whose time matters for "note this moment".
 */

type TimeGetter = () => number | null;

let getter: TimeGetter | null = null;

export function registerPlayerTimeGetter(fn: TimeGetter): () => void {
  getter = fn;
  return () => {
    if (getter === fn) getter = null;
  };
}

export function getCurrentPlayerTime(): number | null {
  if (!getter) return null;
  try {
    const t = getter();
    if (t == null || !Number.isFinite(t) || t < 0) return null;
    return t;
  } catch {
    return null;
  }
}

/**
 * Parallel registry for the player's total duration, published alongside the
 * time getter by the same player. Kept as its own registration rather than
 * widening the time getter's return type, because the existing readers (notes,
 * chapters, chat highlights) only ever want the position and shouldn't have to
 * destructure around a field they ignore.
 *
 * Returns null on live streams and before the player handshake completes —
 * YouTube reports 0 for both, and 0 is not a usable duration.
 */
let durationGetter: TimeGetter | null = null;

export function registerPlayerDurationGetter(fn: TimeGetter): () => void {
  durationGetter = fn;
  return () => {
    if (durationGetter === fn) durationGetter = null;
  };
}

export function getCurrentPlayerDuration(): number | null {
  if (!durationGetter) return null;
  try {
    const d = durationGetter();
    if (d == null || !Number.isFinite(d) || d <= 0) return null;
    return d;
  } catch {
    return null;
  }
}
