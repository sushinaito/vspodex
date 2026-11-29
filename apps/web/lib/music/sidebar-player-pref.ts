/**
 * Client-only UI preference: whether the music player bar (fixed to the
 * bottom of the screen) stays on every console route, so music keeps playing
 * while the viewer browses. Lives in localStorage (no DB) because it's a
 * per-device UX choice, not account-wide state.
 *
 * Default: enabled. When disabled the bar only appears on /music, and leaving
 * /music parks playback until the viewer returns (see use-music-transport).
 *
 * The "sidebar" in these names and in the storage key dates from when the
 * player was a sidebar card; the key stays so saved choices survive.
 */

export const SIDEBAR_PLAYER_PREF_STORAGE_KEY = 'tsubaki:sidebarPlayerAutoPopup:v1';
export const SIDEBAR_PLAYER_PREF_EVENT = 'tsubaki:sidebar-player-pref';

export function readSidebarPlayerAutoPopup(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_PLAYER_PREF_STORAGE_KEY);
    if (raw === null) return true;
    return raw === '1' || raw === 'true';
  } catch {
    return true;
  }
}

export function writeSidebarPlayerAutoPopup(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_PLAYER_PREF_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // localStorage may be unavailable in privacy modes; the UI still updates.
  }
  window.dispatchEvent(new CustomEvent<boolean>(SIDEBAR_PLAYER_PREF_EVENT, { detail: enabled }));
}
