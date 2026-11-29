import type { TranslationKey } from '@/lib/i18n';
import type { PlayerState } from './playback-state';

const MUSIC_PLAYER_FLOAT_MARGIN = 8;

/**
 * Keep the floating panel inside the viewport with a small margin. Width and
 * height are passed by the live drag handler from the actual element rect;
 * fall back to conservative defaults when restoring on first paint (no live
 * rect yet) or resizing.
 */
export function clampFloatingPosition(
  pos: { x: number; y: number },
  width = 280,
  height = 440,
): { x: number; y: number } {
  if (typeof window === 'undefined') return pos;
  const m = MUSIC_PLAYER_FLOAT_MARGIN;
  const maxX = Math.max(m, window.innerWidth - width - m);
  const maxY = Math.max(m, window.innerHeight - height - m);
  return {
    x: Math.max(m, Math.min(maxX, pos.x)),
    y: Math.max(m, Math.min(maxY, pos.y)),
  };
}

/**
 * Map player state → a human status label key, prioritizing ACTUAL playback
 * over the cross-page BGM persistence flag.
 *
 * `isPlaybackActive` is the component's single source of truth for "is the
 * music live right now?" (the same `decideIsPlaying`-derived value that drives
 * the play/pause glyph), so the label can never tell a different story than
 * the icon. The old order checked `!autoplayEnabled` first, which lied: with
 * the cross-page toggle off but a track paused/playing on /music, it read
 * "Off" while the hero showed the track mid-position. Now the BGM-off label
 * only appears when nothing is active AND transport is genuinely unreachable
 * on this surface (`transportReachable` = sidebar-BGM toggle on, or /music).
 */
export function getPlayerStatusLabelKey(
  isPlaybackActive: boolean,
  transportReachable: boolean,
  playing: boolean,
  transportIntent: boolean,
  playerState: PlayerState,
): TranslationKey {
  // 1. Actual playback is live → playing-family (same labels as before).
  if (isPlaybackActive) {
    if (playerState === 'buffering') return 'music.statusBuffering';
    if (playerState === 'loading') return 'music.statusLoading';
    return 'music.statusPlaying';
  }
  // 2. The track finished.
  if (playerState === 'ended') return 'music.statusEnded';
  // 3. Transport intent is on but playback hasn't confirmed live yet — YT is
  //    reconnecting / waking up (mid-session resume, handshake retry).
  if (transportIntent && (playerState === 'buffering' || playerState === 'loading')) {
    return 'music.statusRecovering';
  }
  // 4. A track is loaded but paused/stopped — position is kept; reads as
  //    "Paused" to users.
  if (playing || transportReachable) return 'music.statusStopped';
  // 5. Nothing is active AND the cross-page BGM toggle is off on a non-music
  //    surface — the engine is genuinely off.
  return 'music.statusOff';
}
