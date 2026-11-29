'use client';

/**
 * Watch-later playlist assembled from the Console pages. Saved playlists are
 * user-owned server data; localStorage is only a user-scoped warm cache so
 * auth transitions never expose another session's rows.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  addStreamToPlaylistAction,
  addStreamToPlaylistByIdAction,
  clearStreamPlaylistAction,
  createStreamPlaylistAction,
  listAllStreamPlaylistsAction,
  listStreamPlaylistAction,
  removeStreamFromPlaylistAction,
  removeStreamFromPlaylistByIdAction,
  reorderStreamPlaylistAction,
} from '@/lib/actions/playlists';
import { useViewer } from '@/components/auth/viewer-provider';
import type {
  PlaylistStream,
  PlaylistStreamInput,
  StreamPlaylistSummary,
} from '@/lib/playlists/types';

interface PlaylistState {
  playlist: PlaylistStream[];
  /** All stream playlists (default Play Later first), with which stream IDs
   *  each contains — used by the multi-playlist picker. */
  playlists: StreamPlaylistSummary[];
  hydrated: boolean;
  canSave: boolean;
  add: (s: PlaylistStreamInput) => void;
  remove: (id: string) => void;
  toggle: (s: PlaylistStreamInput) => void;
  reorder: (sourceId: string, targetId: string, playlistId?: string) => void;
  clear: (playlistId?: string) => void;
  /** Returns the URL for the first item in the playlist. */
  firstHref: () => string | null;
  /** True when the stream is saved to any of the user's stream playlists. */
  isSaved: (id: string) => boolean;
  /** True when the stream is saved to the specific playlist. */
  isInPlaylist: (playlistId: string, streamId: string) => boolean;
  addToPlaylistById: (playlistId: string, s: PlaylistStreamInput) => void;
  removeFromPlaylistById: (playlistId: string, streamId: string) => void;
  createPlaylist: (name: string, seedWith?: PlaylistStreamInput) => Promise<string | null>;
}

const PlaylistContext = createContext<PlaylistState | null>(null);
const STORAGE_KEY = 'tsubaki:playlist:v1';
const LEGACY_QUEUE_STORAGE_KEY = 'tsubaki:queue:v1';
const PLAYLIST_MAX = 50;

/**
 * `userId` used to arrive as a prop from the root layout, which meant the
 * layout had to `await getSession()` — a request-time read that forced every
 * route in the app to render dynamically and cost the site its entire CDN
 * cache (see components/theme-script.tsx). The signed-in signal now comes from
 * the browser Supabase client via useViewer(), and the profile id the store is
 * keyed by rides along with the playlist data itself.
 */
export function PlaylistProvider({ children }: { children: React.ReactNode }) {
  const { supabaseUserId, ready } = useViewer();
  const [playlist, setPlaylist] = useState<PlaylistStream[]>([]);
  const [playlists, setPlaylists] = useState<StreamPlaylistSummary[]>([]);
  const [hydrated, setHydrated] = useState(false);
  // Resolved from the server response rather than computed up front: the
  // localStorage key is the *profile* id, which the client cannot derive from
  // the auth session on its own. Same shape as MusicPlaylistProvider.
  const [storageKey, setStorageKey] = useState<string | null>(null);
  const canSave = supabaseUserId !== null;
  // Latest snapshot for callbacks that need the current state without
  // re-creating themselves on every change (e.g. reorder needs the freshest
  // ordering when computing the id-list to send).
  const playlistRef = useRef<PlaylistStream[]>([]);
  // Monotonic counter for backend writes. The refresh that follows a write
  // only applies if no newer write started in the meantime — this prevents an
  // older response from clobbering an in-flight optimistic update.
  const writeSeqRef = useRef(0);

  useEffect(() => {
    playlistRef.current = playlist;
  }, [playlist]);

  // Re-scope everything whenever the signed-in account changes. Unlike the old
  // prop this also fires on client-side sign-in/sign-out, so a session change
  // no longer waits for a server re-render to take effect.
  useEffect(() => {
    // Hold until the first cookie read resolves, otherwise every visitor would
    // briefly look signed-out and wipe their own warm cache below.
    if (!ready) return;
    let cancelled = false;
    writeSeqRef.current += 1;
    setHydrated(false);
    setPlaylist([]);
    setPlaylists([]);
    setStorageKey(null);
    if (!supabaseUserId) {
      clearAllPlaylistStores();
      setHydrated(true);
      return () => {
        cancelled = true;
      };
    }
    clearLegacyPlaylistStores();
    Promise.all([listStreamPlaylistAction(), listAllStreamPlaylistsAction()])
      .then(([defaultResult, allResult]) => {
        if (cancelled) return;
        // The profile id rides along with the playlist data, so the warm cache
        // can only be opened after the server answers — the id is not
        // derivable from the auth session the browser holds.
        const nextStorageKey = allResult.ok ? storageKeyForUser(allResult.data.userId) : null;
        setStorageKey(nextStorageKey);
        if (defaultResult.ok) {
          setPlaylist(defaultResult.data.map(normalizePlaylistStream).slice(0, PLAYLIST_MAX));
        } else {
          // Server data is authoritative, but a failed read shouldn't empty a
          // dock that has a perfectly good warm cache behind it.
          setPlaylist(nextStorageKey ? readPlaylistStore(nextStorageKey) : []);
        }
        setPlaylists(allResult.ok ? allResult.data.playlists : []);
      })
      .catch(() => {
        // Network / server failures shouldn't strand the UI on a loading
        // skeleton — leave whatever state we have and mark hydrated below.
      })
      .finally(() => {
        if (cancelled) return;
        setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [supabaseUserId, ready]);

  const refreshIfLatest = useCallback((seq: number) => {
    if (seq !== writeSeqRef.current) return;
    void Promise.all([listStreamPlaylistAction(), listAllStreamPlaylistsAction()]).then(([defaultResult, allResult]) => {
      if (seq !== writeSeqRef.current) return;
      if (defaultResult.ok) {
        setPlaylist(defaultResult.data.map(normalizePlaylistStream).slice(0, PLAYLIST_MAX));
      } else {
        setPlaylist([]);
      }
      setPlaylists(allResult.ok ? allResult.data.playlists : []);
    });
  }, []);

  // Persist on change. Skip writes until hydrated so we don't blow away
  // existing storage with the empty initial state on first paint.
  useEffect(() => {
    if (!hydrated || !storageKey) return;
    try {
      if (playlist.length === 0) window.localStorage.removeItem(storageKey);
      else window.localStorage.setItem(storageKey, JSON.stringify(playlist));
    } catch {
      // ignore quota errors
    }
  }, [playlist, hydrated, storageKey]);

  const add = useCallback((s: PlaylistStreamInput) => {
    if (!canSave) return;
    setPlaylist((q) => (
      q.some((x) => x.id === s.id) || q.length >= PLAYLIST_MAX
        ? q
        : [...q, normalizePlaylistStream(s)]
    ));
    const seq = ++writeSeqRef.current;
    void addStreamToPlaylistAction(s.id).then(() => refreshIfLatest(seq));
  }, [canSave, refreshIfLatest]);
  const remove = useCallback((id: string) => {
    if (!canSave) return;
    setPlaylist((q) => q.filter((x) => x.id !== id));
    const seq = ++writeSeqRef.current;
    void removeStreamFromPlaylistAction(id).then(() => refreshIfLatest(seq));
  }, [canSave, refreshIfLatest]);
  const toggle = useCallback((s: PlaylistStreamInput) => {
    if (!canSave) return;
    const seq = ++writeSeqRef.current;
    setPlaylist((q) => {
      const saved = q.some((x) => x.id === s.id);
      void (saved ? removeStreamFromPlaylistAction(s.id) : addStreamToPlaylistAction(s.id))
        .then(() => refreshIfLatest(seq));
      if (saved) return q.filter((x) => x.id !== s.id);
      if (q.length >= PLAYLIST_MAX) return q;
      return [...q, normalizePlaylistStream(s)];
    });
  }, [canSave, refreshIfLatest]);
  const reorder = useCallback((sourceId: string, targetId: string, playlistId?: string) => {
    if (!canSave) return;
    if (playlistId) {
      const target = playlists.find((p) => p.id === playlistId);
      if (!target) return;
      const ids = [...target.streamIds];
      const from = ids.indexOf(sourceId);
      const to = ids.indexOf(targetId);
      if (from < 0 || to < 0 || from === to) return;
      ids.splice(from, 1);
      ids.splice(to, 0, sourceId);
      setPlaylists((prev) => prev.map((p) => p.id === playlistId ? { ...p, streamIds: ids } : p));
      const seq = ++writeSeqRef.current;
      void reorderStreamPlaylistAction(ids, playlistId).then(() => refreshIfLatest(seq));
      return;
    }
    const next = movePlaylistItem(playlistRef.current, sourceId, targetId);
    setPlaylist(next);
    const seq = ++writeSeqRef.current;
    const ids = next.map((item) => item.id);
    void reorderStreamPlaylistAction(ids).then(() => refreshIfLatest(seq));
  }, [canSave, playlists, refreshIfLatest]);
  const clear = useCallback((playlistId?: string) => {
    if (!canSave) return;
    if (playlistId) {
      setPlaylists((prev) => prev.map((p) => p.id === playlistId ? { ...p, streamIds: [] } : p));
      const seq = ++writeSeqRef.current;
      void clearStreamPlaylistAction(playlistId).then(() => refreshIfLatest(seq));
      return;
    }
    setPlaylist([]);
    const seq = ++writeSeqRef.current;
    void clearStreamPlaylistAction().then(() => refreshIfLatest(seq));
  }, [canSave, refreshIfLatest]);

  const firstHref = useCallback(() => {
    const first = playlist[0];
    if (!first) return null;
    return `/watch/${first.platform}/${first.platformVideoId}`;
  }, [playlist]);

  // Union across every stream playlist + the optimistic Play Later view.
  // The legacy `playlist` array stays as the source of truth for the dock /
  // default list; the page and picker use `playlists` for custom lists.
  const savedSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of playlist) set.add(item.id);
    for (const pl of playlists) for (const id of pl.streamIds) set.add(id);
    return set;
  }, [playlist, playlists]);

  const isSaved = useCallback((id: string) => savedSet.has(id), [savedSet]);

  const isInPlaylist = useCallback(
    (playlistId: string, streamId: string) => {
      const pl = playlists.find((p) => p.id === playlistId);
      if (!pl) return false;
      if (pl.streamIds.includes(streamId)) return true;
      // Optimistic Play Later membership — `playlist` is the source of truth
      // for the default list before the all-playlists refresh lands.
      if (pl.isDefault && playlist.some((x) => x.id === streamId)) return true;
      return false;
    },
    [playlists, playlist],
  );

  const mutatePlaylistMembership = useCallback(
    (playlistId: string, streamId: string, add: boolean) => {
      setPlaylists((prev) =>
        prev.map((p) => {
          if (p.id !== playlistId) return p;
          const has = p.streamIds.includes(streamId);
          if (add && !has) return { ...p, streamIds: [...p.streamIds, streamId] };
          if (!add && has) return { ...p, streamIds: p.streamIds.filter((id) => id !== streamId) };
          return p;
        }),
      );
    },
    [],
  );

  const addToPlaylistById = useCallback(
    (playlistId: string, s: PlaylistStreamInput) => {
      if (!canSave) return;
      const target = playlists.find((p) => p.id === playlistId);
      mutatePlaylistMembership(playlistId, s.id, true);
      if (target?.isDefault) {
        setPlaylist((q) => (
          q.some((x) => x.id === s.id) || q.length >= PLAYLIST_MAX
            ? q
            : [...q, normalizePlaylistStream(s)]
        ));
      }
      const seq = ++writeSeqRef.current;
      void addStreamToPlaylistByIdAction(playlistId, s.id).then(() => refreshIfLatest(seq));
    },
    [canSave, playlists, mutatePlaylistMembership, refreshIfLatest],
  );

  const removeFromPlaylistById = useCallback(
    (playlistId: string, streamId: string) => {
      if (!canSave) return;
      const target = playlists.find((p) => p.id === playlistId);
      mutatePlaylistMembership(playlistId, streamId, false);
      if (target?.isDefault) {
        setPlaylist((q) => q.filter((x) => x.id !== streamId));
      }
      const seq = ++writeSeqRef.current;
      void removeStreamFromPlaylistByIdAction(playlistId, streamId).then(() => refreshIfLatest(seq));
    },
    [canSave, playlists, mutatePlaylistMembership, refreshIfLatest],
  );

  const createPlaylist = useCallback(
    async (name: string, seedWith?: PlaylistStreamInput): Promise<string | null> => {
      if (!canSave) return null;
      const result = await createStreamPlaylistAction(name);
      if (!result.ok) return null;
      // Optimistically append so the picker sees it immediately, then refresh
      // to pull the authoritative order/membership.
      setPlaylists((prev) => (
        prev.some((p) => p.id === result.data)
          ? prev
          : [...prev, { id: result.data, name, isDefault: false, streamIds: [] }]
      ));
      if (seedWith) {
        mutatePlaylistMembership(result.data, seedWith.id, true);
        const seq = ++writeSeqRef.current;
        void addStreamToPlaylistByIdAction(result.data, seedWith.id).then(() => refreshIfLatest(seq));
      } else {
        const seq = ++writeSeqRef.current;
        refreshIfLatest(seq);
      }
      return result.data;
    },
    [canSave, mutatePlaylistMembership, refreshIfLatest],
  );

  const value = useMemo<PlaylistState>(
    () => ({
      playlist,
      playlists,
      hydrated,
      canSave,
      add,
      remove,
      toggle,
      reorder,
      clear,
      firstHref,
      isSaved,
      isInPlaylist,
      addToPlaylistById,
      removeFromPlaylistById,
      createPlaylist,
    }),
    [
      playlist,
      playlists,
      hydrated,
      canSave,
      add,
      remove,
      toggle,
      reorder,
      clear,
      firstHref,
      isSaved,
      isInPlaylist,
      addToPlaylistById,
      removeFromPlaylistById,
      createPlaylist,
    ],
  );

  return <PlaylistContext.Provider value={value}>{children}</PlaylistContext.Provider>;
}

export function usePlaylist(): PlaylistState {
  const ctx = useContext(PlaylistContext);
  if (!ctx) {
    throw new Error('usePlaylist must be used inside <PlaylistProvider>');
  }
  return ctx;
}

function normalizePlaylistStream(s: PlaylistStreamInput): PlaylistStream {
  return {
    id: s.id,
    platform: s.platform,
    platformVideoId: s.platformVideoId,
    title: s.title,
    thumbnailUrl: s.thumbnailUrl,
    channel: {
      id: s.channel.id,
      slug: s.channel.slug,
      displayName: s.channel.displayName,
      avatarUrl: s.channel.avatarUrl,
    },
    addedAt: normalizeAddedAt(s.addedAt),
  };
}

function movePlaylistItem(
  items: PlaylistStream[],
  sourceId: string,
  targetId: string,
): PlaylistStream[] {
  if (sourceId === targetId) return items;
  const from = items.findIndex((x) => x.id === sourceId);
  const to = items.findIndex((x) => x.id === targetId);
  if (from < 0 || to < 0) return items;
  const next = [...items];
  const [moved] = next.splice(from, 1);
  if (!moved) return items;
  next.splice(to, 0, moved);
  return next;
}

function normalizeAddedAt(value: string | undefined): string {
  if (typeof value === 'string' && !Number.isNaN(new Date(value).getTime())) return value;
  return new Date().toISOString();
}

function isPlaylistStreamLike(x: unknown): x is PlaylistStreamInput {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  const channel = o.channel as Record<string, unknown> | null;
  return (
    typeof o.id === 'string' &&
    (o.platform === 'youtube' || o.platform === 'twitch') &&
    typeof o.platformVideoId === 'string' &&
    typeof o.title === 'string' &&
    (typeof o.thumbnailUrl === 'string' || o.thumbnailUrl === null) &&
    channel !== null &&
    typeof channel === 'object' &&
    typeof channel.id === 'string' &&
    typeof channel.slug === 'string' &&
    typeof channel.displayName === 'string' &&
    (typeof channel.avatarUrl === 'string' || channel.avatarUrl === null)
  );
}

/**
 * Read the user-scoped warm cache. Extracted from the hydration effect because
 * the store can now only be read once the server has told us the profile id,
 * and the same read is needed again on the server-failure fallback path.
 */
function readPlaylistStore(storageKey: string): PlaylistStream[] {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    // Light validation — keep only objects that look like a PlaylistStream.
    return parsed
      .filter((x): x is PlaylistStreamInput => isPlaylistStreamLike(x))
      .map(normalizePlaylistStream)
      .slice(0, PLAYLIST_MAX);
  } catch {
    // Safari private browsing throws on storage; parse errors are equally fatal
    // to the cache and equally non-fatal to the app.
    return [];
  }
}

function storageKeyForUser(userId: string): string {
  return `${STORAGE_KEY}:${userId}`;
}

function clearLegacyPlaylistStores(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(LEGACY_QUEUE_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function clearAllPlaylistStores(): void {
  try {
    for (let i = window.localStorage.length - 1; i >= 0; i -= 1) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      if (key === STORAGE_KEY || key === LEGACY_QUEUE_STORAGE_KEY || key.startsWith(`${STORAGE_KEY}:`)) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // ignore storage errors
  }
}
