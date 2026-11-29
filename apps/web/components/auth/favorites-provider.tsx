'use client';

import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { useViewer } from '@/components/auth/viewer-provider';
import {
  ANON_FOLLOWS_CHANGE_EVENT,
  ANON_FOLLOWS_STORAGE_KEY,
  readAnonFollows,
  toggleAnonFollow,
} from '@/lib/favorites/anon-follows';

/**
 * The viewer's favourited channel ids, resolved on the client.
 *
 * Public pages render the same HTML for everyone so the CDN can serve it, which
 * means they cannot know at render time which channels this visitor follows.
 * This provider fills that gap after hydration: the server ships a page with no
 * favourite state, and the star buttons light up a moment later.
 *
 * For signed-in visitors, the set lives in `ViewerProvider`, which loads it in
 * the same server action as the viewer's identity and BGM preference — one
 * round-trip per identity resolution. For signed-out visitors, follows are
 * stored locally in `localStorage` (`ts-anon-follows`) with zero server calls.
 * Only first-run `/welcome` onboarding offers them to a new account; signing in
 * to an existing account does not merge them.
 */
interface FavoritesState {
  /** Empty until `ready`. */
  favoriteIds: ReadonlySet<string>;
  /** True for both signed-in visitors and hydrated signed-out visitors (local follows). */
  canFavorite: boolean;
  /** True when the viewer is confirmed signed out and follows are stored in localStorage. */
  isAnonymous: boolean;
  /**
   * False until the active follow store has settled (DB read for signed-in,
   * auth check + localStorage read for signed-out). A degraded startup read
   * keeps this false so signed-in controls stay inert rather than toggling blind.
   */
  ready: boolean;
  /** Record the result of a toggle so every other control re-renders in step. */
  setFavorited: (channelId: string, favorited: boolean) => void;
}

const EMPTY: ReadonlySet<string> = new Set();

function subscribeAnonFollows(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === ANON_FOLLOWS_STORAGE_KEY) onStoreChange();
  };
  window.addEventListener(ANON_FOLLOWS_CHANGE_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(ANON_FOLLOWS_CHANGE_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

function getAnonRawSnapshot(): string | null {
  try {
    return window.localStorage.getItem(ANON_FOLLOWS_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function getAnonServerSnapshot(): string | null {
  return null;
}

const FavoritesContext = createContext<FavoritesState>({
  favoriteIds: EMPTY,
  canFavorite: false,
  isAnonymous: false,
  ready: false,
  setFavorited: () => {},
});

export function FavoritesProvider({ children }: { children: React.ReactNode }) {
  const { supabaseUserId, ready: viewerReady, favoriteIds, favoritesReady, setFavorited } = useViewer();
  const anonRaw = useSyncExternalStore(
    subscribeAnonFollows,
    getAnonRawSnapshot,
    getAnonServerSnapshot,
  );
  const anonHydrated = anonRaw !== null;
  const anonIds = useMemo<ReadonlySet<string>>(
    () => (anonRaw ? new Set(readAnonFollows()) : EMPTY),
    [anonRaw],
  );
  const setAnonFavorited = useCallback((channelId: string, favorited: boolean) => {
    toggleAnonFollow(channelId, favorited ? 'follow' : 'unfollow');
  }, []);

  const value = useMemo<FavoritesState>(() => {
    if (supabaseUserId !== null) {
      return {
        favoriteIds,
        canFavorite: true,
        isAnonymous: false,
        ready: favoritesReady,
        setFavorited,
      };
    }
    if (viewerReady) {
      return {
        favoriteIds: anonIds,
        canFavorite: true,
        isAnonymous: true,
        ready: anonHydrated,
        setFavorited: setAnonFavorited,
      };
    }
    // Auth still settling (and SSR): render inert follow button with empty set
    // so TEMP-UNCACHE HTML stays identical for all visitors and never flashes /login.
    return {
      favoriteIds: EMPTY,
      canFavorite: true,
      isAnonymous: false,
      ready: false,
      setFavorited: () => {},
    };
  }, [
    supabaseUserId,
    viewerReady,
    favoriteIds,
    favoritesReady,
    setFavorited,
    anonIds,
    anonHydrated,
    setAnonFavorited,
  ]);

  return <FavoritesContext.Provider value={value}>{children}</FavoritesContext.Provider>;
}

export function useFavorites(): FavoritesState {
  return useContext(FavoritesContext);
}
