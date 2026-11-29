/**
 * Last-known chrome identity, cached per device.
 *
 * CDN-cached pages ship no viewer state, so the chrome (the sidebar account
 * row) resolves it on the client — a server-action round-trip after every hard
 * navigation. This cache remembers the previous answer so a returning signed-in
 * visitor sees their own chrome immediately, with the fresh answer reconciling
 * underneath.
 *
 * They are presentation hints, not authority: nothing here grants access —
 * every real read is still authorised server-side inside the actions — and a
 * stale hint corrects itself the moment the action settles.
 *
 * The cache is keyed by the Supabase auth user id and refuses to answer for a
 * different uid, so a shared browser never paints one account's identity for
 * another. `clearChromeIdentityCaches()` runs whenever identity resolves to
 * anonymous (sign-out included, via `onAuthStateChange`), so nothing lingers
 * after the account is gone.
 */

import type { ViewerProfile } from '@/lib/auth/viewer-profile';

export const VIEWER_PROFILE_CACHE_KEY = 'tsubaki:viewerProfile:v1';
/**
 * Retired with the home page's 追蹤頻道 rail — the followed set is no longer
 * cached per device (the card glow reads `FavoritesProvider` directly, and a
 * late glow costs no layout). Kept only so the clear below still evicts the
 * entry from devices that ran the rail.
 */
export const FOLLOWED_RAIL_CACHE_KEY = 'tsubaki:followedRail:v1';

interface StoredProfile {
  uid: string;
  profile: ViewerProfile;
}

function storage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readCachedViewerProfile(uid: string): ViewerProfile | null {
  const s = storage();
  if (!s) return null;
  try {
    const raw = s.getItem(VIEWER_PROFILE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredProfile>;
    if (parsed.uid !== uid) return null;
    const p = parsed.profile;
    if (!p || typeof p.displayName !== 'string' || typeof p.isAdmin !== 'boolean') return null;
    return {
      profileId: typeof p.profileId === 'string' ? p.profileId : null,
      displayName: p.displayName,
      avatarUrl: typeof p.avatarUrl === 'string' ? p.avatarUrl : null,
      isAdmin: p.isAdmin,
    };
  } catch {
    return null;
  }
}

/** Passing null (the server said "no session") drops the entry. */
export function writeCachedViewerProfile(uid: string, profile: ViewerProfile | null): void {
  const s = storage();
  if (!s) return;
  try {
    if (!profile) {
      s.removeItem(VIEWER_PROFILE_CACHE_KEY);
      return;
    }
    s.setItem(VIEWER_PROFILE_CACHE_KEY, JSON.stringify({ uid, profile } satisfies StoredProfile));
  } catch {
    // Privacy modes can reject writes; the chrome just resolves the slow way.
  }
}

export function clearChromeIdentityCaches(): void {
  const s = storage();
  if (!s) return;
  try {
    s.removeItem(VIEWER_PROFILE_CACHE_KEY);
    s.removeItem(FOLLOWED_RAIL_CACHE_KEY);
  } catch {
    // Best-effort: an unclearable cache still can't answer for the next uid.
  }
}
