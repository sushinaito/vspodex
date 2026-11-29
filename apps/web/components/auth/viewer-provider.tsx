'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import { getStartupStateAction } from '@/lib/actions/startup';
import type { ViewerProfile } from '@/lib/auth/viewer-profile';
import type { MusicPreferenceRow } from '@/lib/music/queries';
import { clearChromeIdentityCaches, readCachedViewerProfile, writeCachedViewerProfile } from '@/lib/auth/client-cache';
import { setDurationReportingIdentity, confirmDurationReportingIdentity } from '@/lib/music/duration-reporter';

/** How the one startup read settled for the current identity. */
export type StartupStatus = 'idle' | 'loading' | 'ready' | 'degraded';

/** A degraded read retries at most this often, and only when the tab is visible. */
export const STARTUP_RETRY_MIN_GAP_MS = 15_000;

interface ViewerState {
  /** Auth identity for local state; not the user_profile primary key. */
  supabaseUserId: string | null;
  ready: boolean;
  /** Cached profile is only a paint hint, never permission to persist durations. */
  profile: ViewerProfile | null;
  /** Settled includes degraded reads; use the separate capability for duration admission. */
  profileReady: boolean;
  /**
   * `degraded`: the server could not answer within its budget. Cached paint
   * stays, nothing is treated as anonymous, and follow controls stay inert.
   */
  startup: StartupStatus;
  /** Empty until a successful read, and always empty for anonymous viewers. */
  favoriteIds: ReadonlySet<string>;
  /** True only after a successful read (or for anonymous viewers, who have nothing to load). */
  favoritesReady: boolean;
  musicPreference: MusicPreferenceRow | null;
  canPersistCatalogDuration: boolean;
  /** Record the result of a toggle so every other control re-renders in step. */
  setFavorited: (channelId: string, favorited: boolean) => void;
  /** Re-run the startup read now. The provider itself only retries a degraded read on visibility, spaced out. */
  refreshStartup: () => void;
}

const EMPTY: ReadonlySet<string> = new Set();

/**
 * Everything the startup read resolves, stamped with the identity it belongs
 * to. Exposure is gated on `owner === supabaseUserId` at render time, so the
 * first render after an account switch already sees an empty slate: an effect
 * that cleared this state would run one render too late, and a keyed child
 * (the BGM player) would have initialised from the previous account's data.
 */
interface OwnedState {
  owner: string | null | undefined;
  profile: ViewerProfile | null;
  profileReady: boolean;
  startup: StartupStatus;
  favoriteIds: ReadonlySet<string>;
  favoritesReady: boolean;
  musicPreference: MusicPreferenceRow | null;
}

const NOTHING: OwnedState = {
  owner: undefined, profile: null, profileReady: false, startup: 'idle',
  favoriteIds: EMPTY, favoritesReady: false, musicPreference: null,
};

const ViewerContext = createContext<ViewerState>({
  supabaseUserId: null, ready: false, profile: null, profileReady: false, startup: 'idle',
  favoriteIds: EMPTY, favoritesReady: false, musicPreference: null,
  canPersistCatalogDuration: false, setFavorited: () => {}, refreshStartup: () => {},
});

/**
 * Client-only chrome identity and the per-viewer state the chrome paints.
 *
 * One server action per identity resolution answers identity, favourites and
 * the saved BGM preference together (`getStartupStateAction`); it used to be
 * three concurrent actions each repeating the Auth call and profile query.
 * Nothing here adds getSession() to root/public server rendering or polls
 * auth. All real data mutations independently authorize inside their server
 * actions.
 *
 * A degraded answer (the server ran out of budget, or Auth was unavailable)
 * keeps the cached paint and leaves the followed set unknown. It never
 * repaints a signed-in visitor as anonymous, and it retries once per
 * visibility change at most every `STARTUP_RETRY_MIN_GAP_MS`.
 */
export function ViewerProvider({ children }: { children: React.ReactNode }) {
  const [supabaseUserId, setSupabaseUserId] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [owned, setOwned] = useState<OwnedState>(NOTHING);
  const [durationIdentity, setDurationIdentity] = useState<{ id: string; admin: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const lastAttemptAt = useRef(0);

  useEffect(() => {
    const supabase = createSupabaseBrowserClient();
    let cancelled = false;
    let sawAuthEvent = false;
    let lastIdentity: string | null = null;
    const applyIdentity = (id: string | null) => {
      // Revoke synchronously with the auth event, before React's next render.
      setDurationReportingIdentity(id);
      if (lastIdentity !== id) setDurationIdentity(null);
      lastIdentity = id;
      setSupabaseUserId(id);
      setReady(true);
    };
    void supabase.auth.getSession().then(({ data }) => {
      if (!cancelled && !sawAuthEvent) applyIdentity(data.session?.user?.id ?? null);
    }).catch(() => {
      if (!cancelled && !sawAuthEvent) applyIdentity(null);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (cancelled) return;
      sawAuthEvent = true;
      applyIdentity(session?.user?.id ?? null);
    });
    return () => {
      cancelled = true;
      setDurationReportingIdentity(null);
      sub.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!supabaseUserId) {
      setOwned({
        owner: null, profile: null, profileReady: true, startup: 'ready',
        favoriteIds: EMPTY, favoritesReady: true, musicPreference: null,
      });
      setDurationIdentity(null);
      clearChromeIdentityCaches();
      return;
    }
    let cancelled = false;
    const uid = supabaseUserId;
    // Updates only ever land on the identity they were fetched for.
    const patch = (next: (prev: OwnedState) => OwnedState) =>
      setOwned((prev) => (prev.owner === uid ? next(prev) : prev));
    // A cached admin flag can paint chrome, but cannot enable network writes.
    const cached = readCachedViewerProfile(uid);
    setOwned((prev) =>
      prev.owner === uid
        // A retry for the same identity keeps what is already painted.
        ? { ...prev, startup: 'loading', profile: prev.profile ?? cached }
        : { owner: uid, profile: cached, profileReady: false, startup: 'loading',
            favoriteIds: EMPTY, favoritesReady: false, musicPreference: null },
    );
    lastAttemptAt.current = Date.now();
    const degrade = () => {
      // Keep cached paint; fail duration admission closed; leave favourites unknown.
      setDurationIdentity(null);
      confirmDurationReportingIdentity(uid, false);
      patch((prev) => ({ ...prev, startup: 'degraded' }));
    };
    void getStartupStateAction()
      .then((state) => {
        if (cancelled) return;
        if (!state.ok) {
          degrade();
          return;
        }
        writeCachedViewerProfile(uid, state.viewer);
        patch((prev) => ({
          ...prev,
          profile: state.viewer,
          favoriteIds: new Set(state.favoriteIds),
          favoritesReady: true,
          musicPreference: state.musicPreference,
          startup: 'ready',
        }));
        const admin = state.viewer?.isAdmin === true;
        setDurationIdentity({ id: uid, admin });
        confirmDurationReportingIdentity(uid, admin);
      })
      .catch(() => {
        if (!cancelled) degrade();
      })
      .finally(() => {
        if (!cancelled) patch((prev) => ({ ...prev, profileReady: true }));
      });
    return () => { cancelled = true; };
  }, [supabaseUserId, ready, attempt]);

  const refreshStartup = useCallback(() => {
    lastAttemptAt.current = Date.now();
    setAttempt((n) => n + 1);
  }, []);

  // Render-time gate: state belongs to exactly one identity.
  const current = owned.owner === supabaseUserId ? owned : NOTHING;

  useEffect(() => {
    if (current.startup !== 'degraded' || typeof document === 'undefined') return;
    const retry = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastAttemptAt.current < STARTUP_RETRY_MIN_GAP_MS) return;
      refreshStartup();
    };
    document.addEventListener('visibilitychange', retry);
    window.addEventListener('focus', retry);
    return () => {
      document.removeEventListener('visibilitychange', retry);
      window.removeEventListener('focus', retry);
    };
  }, [current.startup, refreshStartup]);

  const setFavorited = useCallback((channelId: string, favorited: boolean) => {
    setOwned((prev) => {
      const next = new Set(prev.favoriteIds);
      if (favorited) next.add(channelId);
      else next.delete(channelId);
      return { ...prev, favoriteIds: next };
    });
  }, []);

  const value = useMemo(() => ({
    supabaseUserId, ready,
    profile: current.profile, profileReady: current.profileReady, startup: current.startup,
    favoriteIds: current.favoriteIds, favoritesReady: current.favoritesReady, musicPreference: current.musicPreference,
    canPersistCatalogDuration: !!supabaseUserId && durationIdentity?.id === supabaseUserId && durationIdentity.admin,
    setFavorited, refreshStartup,
  }), [supabaseUserId, ready, current, durationIdentity, setFavorited, refreshStartup]);
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

export function useViewer(): ViewerState {
  return useContext(ViewerContext);
}
