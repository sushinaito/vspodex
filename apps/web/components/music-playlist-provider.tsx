'use client';

import { captureUsage } from '@/lib/usage/client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useI18n } from '@/components/i18n-provider';
import { useViewer } from '@/components/auth/viewer-provider';
import type { MusicTrackRow } from '@/lib/music/queries';
import type {
  MusicPlaylist,
  MusicPlaylistTrack,
  MusicQueueContext,
  MusicRepeatMode,
} from '@/lib/playlists/types';
import {
  DEFAULT_PLAYLIST_NAME_FALLBACK,
  MAX_PLAYLISTS,
  MAX_TRACKS_PER_PLAYLIST,
  normalizePlaylistName,
  normalizeStore,
  pickHydratedActivePlaylistId,
  type MusicPlaylistStore,
} from './music-playlist-hydration';
import {
  addMusicToPlaylistAction,
  createMusicPlaylistAction,
  deleteMusicPlaylistAction,
  listMusicPlaylistsAction,
  removeMusicFromPlaylistAction,
  renameMusicPlaylistAction,
  reorderMusicPlaylistAction,
  updateMusicPlaylistSettingsAction,
} from '@/lib/actions/playlists';

interface MusicPlaylistState {
  hydrated: boolean;
  canSave: boolean;
  playlists: MusicPlaylist[];
  activePlaylistId: string | null;
  activePlaylist: MusicPlaylist | null;
  currentTrack: MusicPlaylistTrack | null;
  /** True when `currentTrack` was only seeded as an unplayed page preview
   *  (e.g., landing on `/music` without pressing Play). Cleared on any explicit
   *  play/select action so visiting `/music` never auto-pins the global bar. */
  isPreviewOnly: boolean;
  /** The track list driving navigation. Returns the active playlist's items
   *  when a playlist is selected, or the implicit queue items otherwise. */
  queueItems: MusicPlaylistTrack[];
  /** Where the queue came from — a playlist name, an implicit queue label, or
   *  null for a true single-shot. */
  queueSourceLabel: string | null;
  repeatMode: MusicRepeatMode;
  shuffle: boolean;
  createPlaylist: (name?: string) => string | null;
  createPlaylistWithTrack: (name: string, track: MusicTrackRow) => string | null;
  refresh: () => void;
  renamePlaylist: (playlistId: string, name: string) => void;
  deletePlaylist: (playlistId: string) => void;
  setActivePlaylist: (playlistId: string | null) => void;
  addTrack: (playlistId: string, track: MusicTrackRow) => void;
  removeTrack: (playlistId: string, trackId: string) => void;
  moveTrack: (playlistId: string, trackId: string, direction: -1 | 1) => void;
  moveTrackTo: (playlistId: string, sourceTrackId: string, targetTrackId: string) => void;
  playTrack: (track: MusicTrackRow, playlistId?: string | null) => void;
  /** Play a track and seed an implicit queue from the surrounding tracks
   *  the user was browsing. Disassociates from any active playlist. */
  playTrackInQueue: (track: MusicTrackRow, queue: MusicTrackRow[], sourceLabel: string | null) => void;
  /** Adopt an orphan currentTrack into an implicit queue. No-ops unless the
   *  current state is "track playing with no playlist and no queue" — i.e.
   *  the rehydrated leftover after a refresh that didn't preserve a queue.
   *  The currentTrack is guaranteed to be the queue's first item, with the
   *  caller-provided shelf appended (deduped). When the provider has no
   *  currentTrack of its own (anonymous users — provider doesn't persist
   *  for them, so the displayed track lives only in LocalMusicPlayer),
   *  the caller can pass `track` as a fallback to adopt at the same time. */
  seedQueueIfOrphan: (
    track: MusicTrackRow | null,
    items: MusicTrackRow[],
    sourceLabel: string | null,
    options?: { preview?: boolean },
  ) => void;
  /** Clear the current playback cursor. Used by the sidebar player's X
   *  button to fully dismiss the panel — without this, `MusicPlayer` /
   *  `LocalMusicPlayer` fall back to `currentTrack` on the next mount and
   *  the panel reappears even after the persisted preference was cleared. */
  clearCurrentTrack: () => void;
  playPlaylist: (playlistId: string, trackId?: string) => void;
  hasTrack: (playlistId: string | null | undefined, trackId: string) => boolean;
  /**
   * Resolve the track that should follow `trackId`. The default semantics are
   * for auto-advance (track ended naturally) — `repeatMode: 'one'` restarts
   * the same track. Pass `{ userInitiated: true }` for manual skip clicks,
   * which treats `repeat: 'one'` as `repeat: 'all'` so the user can actually
   * move forward (matches Spotify / YouTube Music / Apple Music).
   */
  getNextTrack: (trackId: string, options?: { userInitiated?: boolean }) => MusicPlaylistTrack | null;
  getPreviousTrack: (trackId: string) => MusicPlaylistTrack | null;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  /** Whether a manual "next" click would land on a track. False on empty /
   *  single-track playlists, when shuffle history is exhausted with
   *  repeat=off, and when at the last track of a non-repeating playlist. */
  canGoNext: boolean;
  /** Whether a manual "prev" click would land on a track. False on empty /
   *  single-track playlists, when shuffle history is empty, and when at the
   *  first track of a non-repeating playlist. */
  canGoPrevious: boolean;
  /** Whether toggling shuffle is meaningful (need 2+ items to shuffle). */
  canShuffle: boolean;
  /** Whether the repeat mode toggle is meaningful (need at least one item). */
  canRepeat: boolean;
}

// Persisted shape of the player's UI state lives in `./music-playlist-hydration`.
// Stores both transient session state (currentTrack, queueContext,
// repeat/shuffle) and a snapshot of the user's saved playlists. The key is
// scoped by the signed-in profile id, so a sign-out / sign-in transition
// never hydrates another user's saved lists. The snapshot is reconciled with
// the fresh DB result on mount and kept in sync via `refreshIfLatest` after
// every write.

const STORAGE_KEY = 'tsubaki:musicPlaylists:v1';

const MusicPlaylistContext = createContext<MusicPlaylistState | null>(null);

/**
 * `userId` used to arrive as a prop from the root layout, forcing it to
 * `await getSession()` at request time — which made every route dynamic and
 * cost the site its CDN cache (see components/theme-script.tsx). Nothing here
 * needed the server's copy: the profile id that scopes the store is already
 * read out of `listMusicPlaylistsAction()` below, and the prop only ever
 * answered "is anyone signed in, and did that change?" — which useViewer()
 * answers on the client with no round-trip.
 */
export function MusicPlaylistProvider({ children }: { children: React.ReactNode }) {
  const { supabaseUserId, ready } = useViewer();
  const { t } = useI18n();
  const defaultPlaylistName = t('music.defaultPlaylistName');
  const [hydrated, setHydrated] = useState(false);
  const [storageKey, setStorageKey] = useState<string | null>(null);
  const [playlists, setPlaylists] = useState<MusicPlaylist[]>([]);
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const [currentTrack, setCurrentTrack] = useState<MusicPlaylistTrack | null>(null);
  const [isPreviewOnly, setIsPreviewOnly] = useState(false);
  const [queueContext, setQueueContext] = useState<MusicQueueContext | null>(null);
  const [repeatMode, setRepeatMode] = useState<MusicRepeatMode>('all');
  const [shuffle, setShuffle] = useState(false);
  // Sticky-dismiss flag. The X button on the sidebar sets this; any explicit
  // play call clears it. `seedQueueIfOrphan` short-circuits while it's set
  // so a stale `preference.track` snapshot held by the /music picker can't
  // revive the panel via the QueueRail effect.
  const [dismissedUntilExplicitPlay, setDismissedUntilExplicitPlay] = useState(false);
  const canSave = supabaseUserId !== null;
  // Latest playlists snapshot for callbacks that compute payloads from current
  // state (reorder needs the freshest item ids).
  const playlistsRef = useRef<MusicPlaylist[]>([]);
  const activePlaylistIdRef = useRef<string | null>(null);
  // Read from inside `seedQueueIfOrphan` without listing them as deps — that
  // callback runs from a hydration effect on the consumer side, and a deps
  // change would loop the effect.
  const currentTrackRef = useRef<MusicPlaylistTrack | null>(null);
  const queueContextRef = useRef<MusicQueueContext | null>(null);
  const dismissedUntilExplicitPlayRef = useRef(false);
  const pendingPlaylistIdsRef = useRef<Map<string, Promise<string | null>>>(new Map());
  // Monotonic counter for backend writes — only the most recent write's
  // refresh applies, so an older response cannot clobber a newer optimistic
  // update.
  const writeSeqRef = useRef(0);
  // Track ids played in the current shuffle cycle (excluding the currently
  // playing track). When shuffle is on and the user hits "next", we pick from
  // items minus current minus this list — so each track plays at most once
  // before we either reshuffle (repeat=all) or stop (repeat=off). Reset on
  // shuffle toggle, playlist switch, and playPlaylist().
  const shuffleHistoryRef = useRef<string[]>([]);

  useEffect(() => {
    playlistsRef.current = playlists;
  }, [playlists]);

  useEffect(() => {
    activePlaylistIdRef.current = activePlaylistId;
  }, [activePlaylistId]);

  useEffect(() => {
    currentTrackRef.current = currentTrack;
  }, [currentTrack]);

  useEffect(() => {
    queueContextRef.current = queueContext;
  }, [queueContext]);

  useEffect(() => {
    dismissedUntilExplicitPlayRef.current = dismissedUntilExplicitPlay;
  }, [dismissedUntilExplicitPlay]);

  useEffect(() => {
    // Hold until the browser client has read the session cookie. Without this
    // every visitor spends one pass looking signed-out, which would run the
    // sign-out branch below and clear their own scoped store.
    if (!ready) return;
    let cancelled = false;
    writeSeqRef.current += 1;
    setHydrated(false);
    setStorageKey(null);
    pendingPlaylistIdsRef.current.clear();
    setPlaylists([]);
    setActivePlaylistId(null);
    setCurrentTrack(null);
    setIsPreviewOnly(false);
    setQueueContext(null);
    setRepeatMode('all');
    setShuffle(false);
    setDismissedUntilExplicitPlay(false);
    shuffleHistoryRef.current = [];

    if (!supabaseUserId) {
      // Wipe userId-scoped stores so a previous signed-in session's queue
      // doesn't linger in localStorage after sign-out. The un-scoped
      // STORAGE_KEY is the anon slot — preserve it so the implicit queue
      // and current track survive an anon refresh.
      clearScopedMusicPlaylistStores();
      const store = readMusicPlaylistStore(STORAGE_KEY);
      setStorageKey(STORAGE_KEY);
      setCurrentTrack(store?.currentTrack ?? null);
      setQueueContext(store?.queueContext ?? null);
      setRepeatMode(store?.repeatMode ?? 'all');
      setShuffle(store?.shuffle ?? false);
      setDismissedUntilExplicitPlay(store?.dismissedUntilExplicitPlay ?? false);
      setHydrated(true);
      return () => {
        cancelled = true;
      };
    }
    clearLegacyMusicPlaylistStore();

    void listMusicPlaylistsAction()
      .then((result) => {
        if (cancelled) return;
        // Every restore below replaces the current track, so it also ends
        // any preview (see `isPreviewOnly`).
        setIsPreviewOnly(false);
        if (!result.ok) {
          setStorageKey(null);
          pendingPlaylistIdsRef.current.clear();
          setPlaylists([]);
          setActivePlaylistId(null);
          setCurrentTrack(null);
          setQueueContext(null);
          setRepeatMode('all');
          setShuffle(false);
          shuffleHistoryRef.current = [];
          return;
        }
        const nextStorageKey = storageKeyForUser(result.data.userId);
        const store = readMusicPlaylistStore(nextStorageKey);
        const nextPlaylists = result.data.playlists;
        const nextActivePlaylistId = pickHydratedActivePlaylistId(store, nextPlaylists);
        setStorageKey(nextStorageKey);
        pendingPlaylistIdsRef.current.clear();
        setPlaylists(nextPlaylists);
        setActivePlaylistId(nextActivePlaylistId);
        setCurrentTrack(store?.currentTrack ?? null);
        setQueueContext(nextActivePlaylistId === null ? store?.queueContext ?? null : null);
        setRepeatMode(store?.repeatMode ?? 'all');
        setShuffle(store?.shuffle ?? false);
        setDismissedUntilExplicitPlay(store?.dismissedUntilExplicitPlay ?? false);
      })
      .catch(() => {
        if (cancelled) return;
        setStorageKey(null);
        pendingPlaylistIdsRef.current.clear();
        setPlaylists([]);
        setActivePlaylistId(null);
        setCurrentTrack(null);
        setIsPreviewOnly(false);
        setQueueContext(null);
        setRepeatMode('all');
        setShuffle(false);
        shuffleHistoryRef.current = [];
      })
      .finally(() => {
        if (cancelled) return;
        setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [supabaseUserId, ready]);

  useEffect(() => {
    if (!hydrated || !storageKey) return;
    // Never persist an unplayed page preview (e.g. visiting /music without Play).
    if (isPreviewOnly) return;
    // Avoid creating an empty localStorage entry on cold anonymous visits.
    if (
      playlists.length === 0 &&
      activePlaylistId === null &&
      currentTrack === null &&
      queueContext === null &&
      !dismissedUntilExplicitPlay &&
      repeatMode === 'all' &&
      !shuffle
    ) {
      return;
    }
    try {
      const store: MusicPlaylistStore = {
        playlists,
        activePlaylistId,
        currentTrack,
        queueContext,
        repeatMode,
        shuffle,
        dismissedUntilExplicitPlay,
      };
      window.localStorage.setItem(storageKey, JSON.stringify(store));
    } catch {
      // Ignore localStorage quota/storage failures.
    }
  }, [activePlaylistId, currentTrack, dismissedUntilExplicitPlay, hydrated, isPreviewOnly, playlists, queueContext, repeatMode, shuffle, storageKey]);

  // Cross-tab sync. The `storage` event fires in OTHER tabs when this one
  // writes to localStorage — so a Tab A X-close (which sets the sticky
  // dismiss + clears the currentTrack) propagates to Tab B's in-memory
  // provider state. Without this, Tab B keeps a stale currentTrack /
  // queueContext / dismiss-flag until a manual refresh and the user sees
  // the panel still rendered. Scope to the active storage key so we don't
  // wake up on unrelated keys (theme, i18n, etc.).
  useEffect(() => {
    if (!hydrated || !storageKey) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== storageKey) return;
      const store = readMusicPlaylistStore(storageKey);
      // A null read means another tab cleared the slot — fall back to a
      // neutral default so this tab matches.
      setCurrentTrack(store?.currentTrack ?? null);
      // What another tab saved is real playback, never this tab's preview.
      setIsPreviewOnly(false);
      setQueueContext(store?.queueContext ?? null);
      setRepeatMode(store?.repeatMode ?? 'all');
      setShuffle(store?.shuffle ?? false);
      setDismissedUntilExplicitPlay(store?.dismissedUntilExplicitPlay ?? false);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  }, [hydrated, storageKey]);

  const activePlaylist = useMemo(
    () => playlists.find((playlist) => playlist.id === activePlaylistId) ?? null,
    [activePlaylistId, playlists],
  );

  // Mirror the active playlist's persisted repeat/shuffle state into the
  // top-level toggles only when switching to a different playlist. We
  // intentionally don't depend on the toggles' own values here: the user
  // toggling shuffle/repeat updates the playlist row, which would otherwise
  // immediately re-fire this effect and bounce the value back.
  useEffect(() => {
    if (!activePlaylist) return;
    setRepeatMode(activePlaylist.repeatMode);
    setShuffle(activePlaylist.shuffleEnabled);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePlaylist?.id]);

  const refreshIfLatest = useCallback(
    (
      seq: number,
      preferredPlaylistId?: string | null,
      updateActive?: boolean,
    ) => {
      if (seq !== writeSeqRef.current) return;
      void listMusicPlaylistsAction().then((result) => {
        if (!result.ok) {
          if (seq !== writeSeqRef.current) return;
          setStorageKey(null);
          pendingPlaylistIdsRef.current.clear();
          setPlaylists([]);
          setActivePlaylistId(null);
          setCurrentTrack(null);
          setIsPreviewOnly(false);
          setQueueContext(null);
          shuffleHistoryRef.current = [];
          return;
        }
        if (seq !== writeSeqRef.current) return;
        const nextPlaylists = result.data.playlists;
        setStorageKey(storageKeyForUser(result.data.userId));
        pendingPlaylistIdsRef.current.clear();
        setPlaylists(nextPlaylists);
        if (!updateActive) return;
        setActivePlaylistId((current) => {
          if (preferredPlaylistId && nextPlaylists.some((p) => p.id === preferredPlaylistId)) {
            return preferredPlaylistId;
          }
          if (current && nextPlaylists.some((p) => p.id === current)) return current;
          return nextPlaylists[0]?.id ?? null;
        });
      });
    },
    [],
  );

  const createBackendPlaylist = useCallback((localId: string, name: string) => {
    const promise = createMusicPlaylistAction(name)
      .then((result) => {
        const realId = result.ok ? result.data : null;
        if (realId) pendingPlaylistIdsRef.current.set(localId, Promise.resolve(realId));
        else pendingPlaylistIdsRef.current.delete(localId);
        return realId;
      })
      .catch(() => {
        pendingPlaylistIdsRef.current.delete(localId);
        return null;
      });
    pendingPlaylistIdsRef.current.set(localId, promise);
    return promise;
  }, []);

  const refresh = useCallback(() => {
    if (!canSave) {
      setStorageKey(null);
      pendingPlaylistIdsRef.current.clear();
      setPlaylists([]);
      setActivePlaylistId(null);
      return;
    }
    void listMusicPlaylistsAction().then((result) => {
      if (!result.ok) {
        setStorageKey(null);
        pendingPlaylistIdsRef.current.clear();
        setPlaylists([]);
        setActivePlaylistId(null);
        setCurrentTrack(null);
        setIsPreviewOnly(false);
        setQueueContext(null);
        return;
      }
      const nextPlaylists = result.data.playlists;
      setStorageKey(storageKeyForUser(result.data.userId));
      pendingPlaylistIdsRef.current.clear();
      setPlaylists(nextPlaylists);
      setActivePlaylistId((current) => {
        if (current && nextPlaylists.some((playlist) => playlist.id === current)) return current;
        return nextPlaylists[0]?.id ?? null;
      });
    });
  }, [canSave]);

  const createPlaylist = useCallback((name = defaultPlaylistName) => {
    if (!canSave) return null;
    const now = new Date().toISOString();
    const id = createLocalId();
    const trimmedName = uniquePlaylistName(name, playlistsRef.current, defaultPlaylistName);
    const playlist: MusicPlaylist = {
      id,
      name: trimmedName,
      description: null,
      visibility: 'private',
      shareToken: null,
      publishedAt: null,
      importSource: 'manual',
      items: [],
      repeatMode: 'all',
      shuffleEnabled: false,
      createdAt: now,
      updatedAt: now,
    };
    setPlaylists((current) => (current.length >= MAX_PLAYLISTS ? current : [...current, playlist]));
    setActivePlaylistId((current) => current ?? id);
    const seq = ++writeSeqRef.current;
    void createBackendPlaylist(id, trimmedName).then((realId) => {
      refreshIfLatest(seq, realId, true);
    });
    return id;
  }, [canSave, createBackendPlaylist, defaultPlaylistName, refreshIfLatest]);

  const createPlaylistWithTrack = useCallback((name: string, track: MusicTrackRow) => {
    if (!canSave) return null;
    const trackUsage = captureUsage();
    trackUsage('playlists', 'attempted');
    const now = new Date().toISOString();
    const id = createLocalId();
    const trimmedName = uniquePlaylistName(name, playlistsRef.current, defaultPlaylistName);
    const playlist: MusicPlaylist = {
      id,
      name: trimmedName,
      description: null,
      visibility: 'private',
      shareToken: null,
      publishedAt: null,
      importSource: 'manual',
      items: [toMusicPlaylistTrack(track)],
      repeatMode: 'all',
      shuffleEnabled: false,
      createdAt: now,
      updatedAt: now,
    };
    setPlaylists((current) => (current.length >= MAX_PLAYLISTS ? current : [...current, playlist]));
    setActivePlaylistId(id);
    setQueueContext(null);
    setDismissedUntilExplicitPlay(false);
    shuffleHistoryRef.current = [];
    const seq = ++writeSeqRef.current;
    void createBackendPlaylist(id, trimmedName)
      .then(async (realId) => {
        if (!realId) return null;
        trackUsage('playlists', 'attempted');
        const result = await addMusicToPlaylistAction(realId, track.id);
        trackUsage('playlists', result.ok ? 'succeeded' : 'failed');
        return result.ok ? realId : null;
      })
      .then((realId) => {
        if (!realId) trackUsage('playlists', 'failed');
        refreshIfLatest(seq, realId, true);
      })
      .catch(() => {
        trackUsage('playlists', 'failed');
        refreshIfLatest(seq, null, true);
      });
    return id;
  }, [canSave, createBackendPlaylist, defaultPlaylistName, refreshIfLatest]);

  const renamePlaylist = useCallback((playlistId: string, name: string) => {
    if (!canSave) return;
    const nextName = normalizePlaylistName(name, defaultPlaylistName);
    setPlaylists((current) =>
      current.map((playlist) =>
        playlist.id === playlistId
          ? { ...playlist, name: nextName, updatedAt: new Date().toISOString() }
          : playlist,
      ),
    );
    const seq = ++writeSeqRef.current;
    void renameMusicPlaylistAction(playlistId, nextName).then(() => refreshIfLatest(seq));
  }, [canSave, defaultPlaylistName, refreshIfLatest]);

  const deletePlaylist = useCallback((playlistId: string) => {
    if (!canSave) return;
    if (playlistsRef.current.length <= 1) return;
    setPlaylists((current) => current.filter((playlist) => playlist.id !== playlistId));
    setActivePlaylistId((current) => (current === playlistId ? null : current));
    const seq = ++writeSeqRef.current;
    void deleteMusicPlaylistAction(playlistId).then(() => refreshIfLatest(seq, null, true));
  }, [canSave, refreshIfLatest]);

  const setActivePlaylist = useCallback((playlistId: string | null) => {
    if (!canSave && playlistId !== null) return;
    setActivePlaylistId(playlistId);
    // Switching to a saved playlist supersedes any implicit queue.
    if (playlistId !== null) setQueueContext(null);
    shuffleHistoryRef.current = [];
  }, [canSave]);

  const addTrack = useCallback((playlistId: string, track: MusicTrackRow) => {
    if (!canSave) return;
    const trackUsage = captureUsage();
    trackUsage('playlists', 'attempted');
    setPlaylists((current) =>
      current.map((playlist) => {
        if (playlist.id !== playlistId) return playlist;
        if (playlist.items.some((item) => item.id === track.id)) return playlist;
        if (playlist.items.length >= MAX_TRACKS_PER_PLAYLIST) return playlist;
        return {
          ...playlist,
          items: [...playlist.items, toMusicPlaylistTrack(track)],
          updatedAt: new Date().toISOString(),
        };
      }),
    );
    const seq = ++writeSeqRef.current;
    const pendingPlaylistId = pendingPlaylistIdsRef.current.get(playlistId);
    const shouldUpdateActive = activePlaylistIdRef.current === playlistId;
    void (pendingPlaylistId ?? Promise.resolve(playlistId))
      .then(async (realPlaylistId) => {
        if (!realPlaylistId) return null;
        trackUsage('playlists', 'attempted');
        const result = await addMusicToPlaylistAction(realPlaylistId, track.id);
        trackUsage('playlists', result.ok ? 'succeeded' : 'failed');
        return result.ok ? realPlaylistId : null;
      })
      .then((realPlaylistId) => {
        if (!realPlaylistId) trackUsage('playlists', 'failed');
        refreshIfLatest(seq, realPlaylistId, shouldUpdateActive);
      })
      .catch(() => {
        trackUsage('playlists', 'failed');
        refreshIfLatest(seq, null, shouldUpdateActive);
      });
  }, [canSave, refreshIfLatest]);

  const removeTrack = useCallback((playlistId: string, trackId: string) => {
    if (!canSave) return;
    setPlaylists((current) =>
      current.map((playlist) =>
        playlist.id === playlistId
          ? {
              ...playlist,
              items: playlist.items.filter((item) => item.id !== trackId),
              updatedAt: new Date().toISOString(),
            }
          : playlist,
      ),
    );
    setCurrentTrack((current) => (current?.id === trackId ? null : current));
    const seq = ++writeSeqRef.current;
    void removeMusicFromPlaylistAction(playlistId, trackId).then(() => refreshIfLatest(seq));
  }, [canSave, refreshIfLatest]);

  const moveTrack = useCallback((playlistId: string, trackId: string, direction: -1 | 1) => {
    if (!canSave) return;
    setPlaylists((current) =>
      current.map((playlist) => {
        if (playlist.id !== playlistId) return playlist;
        const from = playlist.items.findIndex((item) => item.id === trackId);
        const to = from + direction;
        if (from < 0 || to < 0 || to >= playlist.items.length) return playlist;
        const items = [...playlist.items];
        const [moved] = items.splice(from, 1);
        if (!moved) return playlist;
        items.splice(to, 0, moved);
        return { ...playlist, items, updatedAt: new Date().toISOString() };
      }),
    );
    // Use the freshest snapshot — `playlists` from the closure may lag the
    // optimistic update we just queued.
    const latest = playlistsRef.current.find((candidate) => candidate.id === playlistId);
    if (latest) {
      const ids = moveTrackIds(latest.items.map((item) => item.id), trackId, direction);
      const seq = ++writeSeqRef.current;
      void reorderMusicPlaylistAction(playlistId, ids).then(() => refreshIfLatest(seq));
    }
  }, [canSave, refreshIfLatest]);

  const moveTrackTo = useCallback((playlistId: string, sourceTrackId: string, targetTrackId: string) => {
    if (!canSave) return;
    if (sourceTrackId === targetTrackId) return;
    setPlaylists((current) =>
      current.map((playlist) => {
        if (playlist.id !== playlistId) return playlist;
        const items = moveTrackItemsTo(playlist.items, sourceTrackId, targetTrackId);
        if (items === playlist.items) return playlist;
        return { ...playlist, items, updatedAt: new Date().toISOString() };
      }),
    );
    const latest = playlistsRef.current.find((candidate) => candidate.id === playlistId);
    if (!latest) return;
    const currentIds = latest.items.map((item) => item.id);
    const ids = moveTrackIdTo(currentIds, sourceTrackId, targetTrackId);
    if (ids === currentIds) return;
    const seq = ++writeSeqRef.current;
    void reorderMusicPlaylistAction(playlistId, ids).then(() => refreshIfLatest(seq));
  }, [canSave, refreshIfLatest]);

  const playTrack = useCallback((track: MusicTrackRow, playlistId?: string | null) => {
    setCurrentTrack(toMusicPlaylistTrack(track));
    setIsPreviewOnly(false);
    if (playlistId !== undefined) setActivePlaylistId(playlistId);
    setDismissedUntilExplicitPlay(false);
  }, []);

  const playTrackInQueue = useCallback(
    (track: MusicTrackRow, queue: MusicTrackRow[], sourceLabel: string | null) => {
      setCurrentTrack(toMusicPlaylistTrack(track));
      setIsPreviewOnly(false);
      // Detach from any saved playlist — this is an implicit queue.
      setActivePlaylistId(null);
      // Filter to unique ids in case the caller passed an unsanitised list,
      // and strip the surrounding context to plain MusicPlaylistTrack values
      // so persistence + subsequent navigation work consistently.
      const seen = new Set<string>();
      const items = queue.reduce<MusicPlaylistTrack[]>((acc, candidate) => {
        if (seen.has(candidate.id)) return acc;
        seen.add(candidate.id);
        acc.push(toMusicPlaylistTrack(candidate));
        return acc;
      }, []);
      setQueueContext({ items, sourceLabel });
      setDismissedUntilExplicitPlay(false);
      shuffleHistoryRef.current = [];
    },
    [],
  );

  const seedQueueIfOrphan = useCallback(
    (
      track: MusicTrackRow | null,
      items: MusicTrackRow[],
      sourceLabel: string | null,
      options?: { preview?: boolean },
    ) => {
      // Honor the sticky dismiss. The user clicked X — even if a downstream
      // consumer still has a stale `preference.track` snapshot to offer as
      // `track`, the panel must stay gone until the user explicitly plays.
      if (dismissedUntilExplicitPlayRef.current) return;
      // Only adopt true orphans — a track that survived a refresh without a
      // playlist association *and* without an implicit queue. If the user
      // already has a playlist or a queue, leave it alone.
      const liveCt = currentTrackRef.current;
      const ct = liveCt ?? (track ? toMusicPlaylistTrack(track) : null);
      if (!ct) return;
      if (activePlaylistIdRef.current) return;
      if (queueContextRef.current) return;
      const seen = new Set<string>([ct.id]);
      const queue: MusicPlaylistTrack[] = [ct];
      for (const candidate of items) {
        if (seen.has(candidate.id)) continue;
        seen.add(candidate.id);
        queue.push(toMusicPlaylistTrack(candidate));
      }
      // A queue of just the orphan itself isn't useful — the rail would still
      // show "no queue" semantics. Skip rather than persist a degenerate one.
      if (queue.length <= 1) return;
      // Anonymous users never get a provider currentTrack on hydration (the
      // provider doesn't read localStorage when userId is null), so the
      // displayed track is held purely on LocalMusicPlayer's local state.
      // Adopt that into the provider here so skip/shuffle controls have a
      // currentTrack to operate against.
      if (!liveCt) {
        setCurrentTrack(ct);
        if (options?.preview) setIsPreviewOnly(true);
      }
      setQueueContext({ items: queue, sourceLabel });
    },
    [],
  );

  const clearCurrentTrack = useCallback(() => {
    setCurrentTrack(null);
    setIsPreviewOnly(false);
    // Latch the sticky-dismiss flag. Subsequent `seedQueueIfOrphan` calls
    // (e.g. the QueueRail effect when the user navigates to /music while
    // a stale `preference.track` is still in flight) will no-op until an
    // explicit play call clears the flag.
    setDismissedUntilExplicitPlay(true);
    shuffleHistoryRef.current = [];
  }, []);

  const playPlaylist = useCallback((playlistId: string, trackId?: string) => {
    const playlist = playlists.find((candidate) => candidate.id === playlistId);
    if (!playlist || playlist.items.length === 0) return;
    const track = trackId
      ? playlist.items.find((item) => item.id === trackId) ?? playlist.items[0]
      : playlist.items[0];
    if (!track) return;
    setActivePlaylistId(playlistId);
    setQueueContext(null);
    setCurrentTrack(track);
    setIsPreviewOnly(false);
    setDismissedUntilExplicitPlay(false);
    shuffleHistoryRef.current = [];
  }, [playlists]);

  const hasTrack = useCallback(
    (playlistId: string | null | undefined, trackId: string) => {
      const playlist = playlists.find((candidate) => candidate.id === playlistId);
      return playlist ? playlist.items.some((item) => item.id === trackId) : false;
    },
    [playlists],
  );

  // Effective queue — either the active playlist's items or the implicit
  // queue from `playTrackInQueue`. Skip / shuffle / repeat operate on this.
  const queueItems: MusicPlaylistTrack[] = useMemo(
    () => activePlaylist?.items ?? queueContext?.items ?? [],
    [activePlaylist?.items, queueContext?.items],
  );
  const queueSourceLabel: string | null = activePlaylist?.name ?? queueContext?.sourceLabel ?? null;

  const getNextTrack = useCallback(
    (trackId: string, options?: { userInitiated?: boolean }) => {
      const result = computeNext(
        queueItems,
        trackId,
        repeatMode,
        shuffle,
        shuffleHistoryRef.current,
        options?.userInitiated ?? false,
      );
      shuffleHistoryRef.current = result.nextHistory;
      return result.pick;
    },
    [queueItems, repeatMode, shuffle],
  );

  const getPreviousTrack = useCallback(
    (trackId: string) => {
      const result = computePrevious(
        queueItems,
        trackId,
        repeatMode,
        shuffle,
        shuffleHistoryRef.current,
      );
      shuffleHistoryRef.current = result.nextHistory;
      return result.pick;
    },
    [queueItems, repeatMode, shuffle],
  );

  // Skip-button enable flags. Computed with `userInitiated: true` so they
  // reflect what a manual skip click would do (treats repeat-one as
  // repeat-all so the user can actually move forward, matching Spotify et
  // al.). The shuffle history ref doesn't trigger re-renders on its own,
  // but every reactive change that affects skip state (currentTrack, items,
  // repeatMode, shuffle) goes through React state — so a fresh render
  // computes on the latest ref value.
  const canGoNext = (() => {
    if (!currentTrack) return false;
    // 1-or-fewer-track queues can only restart, not skip — match Spotify /
    // YT Music / Apple Music UX (skip controls grey out for single-item).
    if (queueItems.length <= 1) return false;
    return computeNext(
      queueItems,
      currentTrack.id,
      repeatMode,
      shuffle,
      shuffleHistoryRef.current,
      true,
    ).pick !== null;
  })();

  const canGoPrevious = (() => {
    if (!currentTrack) return false;
    if (queueItems.length <= 1) return false;
    return computePrevious(
      queueItems,
      currentTrack.id,
      repeatMode,
      shuffle,
      shuffleHistoryRef.current,
    ).pick !== null;
  })();

  const canShuffle = queueItems.length > 1;
  const canRepeat = queueItems.length > 0;

  const toggleShuffle = useCallback(() => {
    setShuffle((current) => {
      const next = !current;
      // Reset cycle on toggle — entering shuffle starts fresh, exiting
      // shuffle clears stale history.
      shuffleHistoryRef.current = [];
      if (activePlaylistId) {
        setPlaylists((currentPlaylists) =>
          currentPlaylists.map((playlist) =>
            playlist.id === activePlaylistId
              ? { ...playlist, shuffleEnabled: next, updatedAt: new Date().toISOString() }
              : playlist,
          ),
        );
      }
      if (canSave && activePlaylistId) {
        const seq = ++writeSeqRef.current;
        void updateMusicPlaylistSettingsAction(activePlaylistId, { shuffleEnabled: next })
          .then(() => refreshIfLatest(seq));
      }
      return next;
    });
  }, [activePlaylistId, canSave, refreshIfLatest]);
  const cycleRepeat = useCallback(() => {
    setRepeatMode((current) => {
      const next = current === 'all' ? 'one' : current === 'one' ? 'off' : 'all';
      if (activePlaylistId) {
        setPlaylists((currentPlaylists) =>
          currentPlaylists.map((playlist) =>
            playlist.id === activePlaylistId
              ? { ...playlist, repeatMode: next, updatedAt: new Date().toISOString() }
              : playlist,
          ),
        );
      }
      if (canSave && activePlaylistId) {
        const seq = ++writeSeqRef.current;
        void updateMusicPlaylistSettingsAction(activePlaylistId, { repeatMode: next })
          .then(() => refreshIfLatest(seq));
      }
      return next;
    });
  }, [activePlaylistId, canSave, refreshIfLatest]);

  const value = useMemo<MusicPlaylistState>(
    () => ({
      hydrated,
      canSave,
      playlists,
      activePlaylistId,
      activePlaylist,
      currentTrack,
      isPreviewOnly,
      queueItems,
      queueSourceLabel,
      repeatMode,
      shuffle,
      createPlaylist,
      createPlaylistWithTrack,
      refresh,
      renamePlaylist,
      deletePlaylist,
      setActivePlaylist,
      addTrack,
      removeTrack,
      moveTrack,
      moveTrackTo,
      playTrack,
      playTrackInQueue,
      seedQueueIfOrphan,
      clearCurrentTrack,
      playPlaylist,
      hasTrack,
      getNextTrack,
      getPreviousTrack,
      toggleShuffle,
      cycleRepeat,
      canGoNext,
      canGoPrevious,
      canShuffle,
      canRepeat,
    }),
    [
      activePlaylist,
      activePlaylistId,
      addTrack,
      canSave,
      canGoNext,
      canGoPrevious,
      canRepeat,
      canShuffle,
      clearCurrentTrack,
      createPlaylist,
      createPlaylistWithTrack,
      currentTrack,
      cycleRepeat,
      deletePlaylist,
      getNextTrack,
      getPreviousTrack,
      hasTrack,
      hydrated,
      isPreviewOnly,
      moveTrack,
      moveTrackTo,
      playPlaylist,
      playTrack,
      playTrackInQueue,
      seedQueueIfOrphan,
      playlists,
      queueItems,
      queueSourceLabel,
      refresh,
      removeTrack,
      renamePlaylist,
      repeatMode,
      setActivePlaylist,
      shuffle,
      toggleShuffle,
    ],
  );

  return <MusicPlaylistContext.Provider value={value}>{children}</MusicPlaylistContext.Provider>;
}

export function useMusicPlaylists(): MusicPlaylistState {
  const context = useContext(MusicPlaylistContext);
  if (!context) throw new Error('useMusicPlaylists must be used inside <MusicPlaylistProvider>');
  return context;
}

/**
 * Pure successor logic — given a playlist snapshot, return the next track and
 * the new shuffle history that should be persisted.
 *
 * `userInitiated` distinguishes auto-advance (track ended naturally) from a
 * manual skip click. On auto-advance, `repeat: 'one'` restarts the same
 * track. On a user click, `repeat: 'one'` is treated as `'all'` so the user
 * can still move forward — matches Spotify / YouTube Music / Apple Music.
 */
function computeNext(
  items: MusicPlaylistTrack[],
  trackId: string,
  repeatMode: MusicRepeatMode,
  shuffle: boolean,
  history: string[],
  userInitiated: boolean,
): { pick: MusicPlaylistTrack | null; nextHistory: string[] } {
  if (items.length === 0) return { pick: null, nextHistory: [] };
  if (repeatMode === 'one' && !userInitiated) {
    const idx = items.findIndex((item) => item.id === trackId);
    return { pick: idx >= 0 ? items[idx] ?? null : items[0] ?? null, nextHistory: history };
  }
  // For skip semantics, repeat-one is masked as repeat-all so the user can
  // actually advance through the playlist.
  const effectiveRepeat: MusicRepeatMode = userInitiated && repeatMode === 'one' ? 'all' : repeatMode;
  if (shuffle && items.length > 1) {
    const validHistory = history.filter((id) => items.some((item) => item.id === id));
    const playedSet = new Set([...validHistory, trackId]);
    const pool = items.filter((item) => !playedSet.has(item.id));
    if (pool.length > 0) {
      const pick = pool[Math.floor(Math.random() * pool.length)] ?? null;
      return { pick, nextHistory: pick ? [...validHistory, trackId] : validHistory };
    }
    if (effectiveRepeat === 'all') {
      const reshufflePool = items.filter((item) => item.id !== trackId);
      const pick = reshufflePool.length > 0
        ? reshufflePool[Math.floor(Math.random() * reshufflePool.length)] ?? null
        : items[0] ?? null;
      return { pick, nextHistory: pick ? [trackId] : [] };
    }
    return { pick: null, nextHistory: validHistory };
  }
  const currentIndex = items.findIndex((item) => item.id === trackId);
  const nextIndex = (currentIndex >= 0 ? currentIndex : -1) + 1;
  if (nextIndex >= 0 && nextIndex < items.length) return { pick: items[nextIndex] ?? null, nextHistory: history };
  if (effectiveRepeat === 'all') return { pick: items[0] ?? null, nextHistory: history };
  return { pick: null, nextHistory: history };
}

/**
 * Pure predecessor logic. Prev is always user-initiated (auto-advance never
 * goes backward), so repeat-one is treated as repeat-all here too.
 */
function computePrevious(
  items: MusicPlaylistTrack[],
  trackId: string,
  repeatMode: MusicRepeatMode,
  shuffle: boolean,
  history: string[],
): { pick: MusicPlaylistTrack | null; nextHistory: string[] } {
  if (items.length === 0) return { pick: null, nextHistory: [] };
  if (shuffle && items.length > 1) {
    const validHistory = history.filter((id) => items.some((item) => item.id === id));
    if (validHistory.length === 0) return { pick: null, nextHistory: [] };
    const previousId = validHistory[validHistory.length - 1];
    return {
      pick: previousId ? items.find((item) => item.id === previousId) ?? null : null,
      nextHistory: validHistory.slice(0, -1),
    };
  }
  const currentIndex = items.findIndex((item) => item.id === trackId);
  const prevIndex = (currentIndex >= 0 ? currentIndex : items.length) - 1;
  if (prevIndex >= 0 && prevIndex < items.length) return { pick: items[prevIndex] ?? null, nextHistory: history };
  if (repeatMode === 'all' || repeatMode === 'one') return { pick: items[items.length - 1] ?? null, nextHistory: history };
  return { pick: null, nextHistory: history };
}

function toMusicPlaylistTrack(track: MusicTrackRow): MusicPlaylistTrack {
  return {
    ...track,
    channel: { ...track.channel },
    addedAt: 'addedAt' in track && typeof track.addedAt === 'string'
      ? track.addedAt
      : new Date().toISOString(),
  };
}

function uniquePlaylistName(name: string, playlists: readonly MusicPlaylist[], fallback = DEFAULT_PLAYLIST_NAME_FALLBACK): string {
  const normalized = normalizePlaylistName(name, fallback);
  const used = new Set(playlists.map((playlist) => playlist.name));
  if (!used.has(normalized)) return normalized;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const label = ` ${suffix}`;
    const candidate = `${normalized.slice(0, 48 - label.length)}${label}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${normalized.slice(0, 40)} ${Date.now().toString(36).slice(-6)}`;
}

function storageKeyForUser(userId: string): string {
  return `${STORAGE_KEY}:${userId}`;
}

function readMusicPlaylistStore(key: string): MusicPlaylistStore | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? normalizeStore(JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function clearLegacyMusicPlaylistStore(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore localStorage quota/storage failures.
  }
}

function clearScopedMusicPlaylistStores(): void {
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      if (key.startsWith(`${STORAGE_KEY}:`)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore localStorage quota/storage failures.
  }
}

function createLocalId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `music-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function moveTrackIds(ids: string[], trackId: string, direction: -1 | 1): string[] {
  const from = ids.indexOf(trackId);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= ids.length) return ids;
  const next = [...ids];
  const [moved] = next.splice(from, 1);
  if (!moved) return ids;
  next.splice(to, 0, moved);
  return next;
}

function moveTrackIdTo(ids: string[], sourceId: string, targetId: string): string[] {
  if (sourceId === targetId) return ids;
  const from = ids.indexOf(sourceId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0) return ids;
  const next = [...ids];
  const [moved] = next.splice(from, 1);
  if (!moved) return ids;
  next.splice(to, 0, moved);
  return next;
}

function moveTrackItemsTo(
  items: MusicPlaylistTrack[],
  sourceId: string,
  targetId: string,
): MusicPlaylistTrack[] {
  const currentIds = items.map((item) => item.id);
  const ids = moveTrackIdTo(currentIds, sourceId, targetId);
  if (ids === currentIds) return items;
  const byId = new Map(items.map((item) => [item.id, item]));
  return ids.map((id) => byId.get(id)).filter((item): item is MusicPlaylistTrack => item != null);
}
