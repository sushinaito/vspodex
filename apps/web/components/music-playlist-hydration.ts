import type {
  MusicPlaylist,
  MusicPlaylistImportSource,
  MusicPlaylistTrack,
  MusicQueueContext,
  MusicRepeatMode,
} from '@/lib/playlists/types';

/**
 * The shape we persist to localStorage for the music playlist provider.
 * Defined here (rather than inside the provider) so the pure hydration
 * helpers below are importable from tests without dragging in the provider's
 * React state and server-action imports.
 */
export interface MusicPlaylistStore {
  playlists: MusicPlaylist[];
  activePlaylistId: string | null;
  currentTrack: MusicPlaylistTrack | null;
  queueContext: MusicQueueContext | null;
  repeatMode: MusicRepeatMode;
  shuffle: boolean;
  /** Set when the user dismisses the sidebar via the X button. Suppresses
   *  `seedQueueIfOrphan` from re-hydrating a `currentTrack` (e.g. from a
   *  stale `preference.track` snapshot the picker still holds) so the panel
   *  stays gone until the user explicitly plays again. Any explicit play
   *  call (`playTrack`, `playTrackInQueue`, `playPlaylist`) clears it. */
  dismissedUntilExplicitPlay: boolean;
}

export const MAX_PLAYLISTS = 24;
export const MAX_TRACKS_PER_PLAYLIST = 200;
export const DEFAULT_PLAYLIST_NAME_FALLBACK = 'My BGM';

export function normalizePlaylistName(name: string, fallback: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 48) : fallback;
}

function normalizeDate(value: string): string {
  return Number.isNaN(new Date(value).getTime()) ? new Date().toISOString() : value;
}

function normalizeImportSource(value: unknown): MusicPlaylistImportSource {
  return value === 'tsubaki_share' || value === 'json' || value === 'youtube' ? value : 'manual';
}

function isMusicPlaylistTrackLike(value: unknown): value is MusicPlaylistTrack {
  if (!value || typeof value !== 'object') return false;
  const object = value as Record<string, unknown>;
  const channel = object.channel as Record<string, unknown> | null;
  return (
    typeof object.id === 'string' &&
    (object.platform === 'youtube' || object.platform === 'twitch') &&
    typeof object.platformVideoId === 'string' &&
    typeof object.title === 'string' &&
    (typeof object.thumbnailUrl === 'string' || object.thumbnailUrl === null) &&
    (typeof object.durationSeconds === 'number' || object.durationSeconds === null) &&
    typeof object.isFavoriteChannel === 'boolean' &&
    channel !== null &&
    typeof channel === 'object' &&
    typeof channel.id === 'string' &&
    typeof channel.slug === 'string' &&
    typeof channel.displayName === 'string' &&
    (typeof channel.avatarUrl === 'string' || channel.avatarUrl === null) &&
    (typeof channel.accentColor === 'string' || channel.accentColor === null) &&
    (typeof channel.country === 'string' || channel.country === null) &&
    typeof object.addedAt === 'string'
  );
}

function normalizePlaylistTrack(track: MusicPlaylistTrack): MusicPlaylistTrack {
  return {
    id: track.id,
    platform: track.platform,
    platformVideoId: track.platformVideoId,
    title: track.title,
    thumbnailUrl: track.thumbnailUrl,
    durationSeconds: track.durationSeconds,
    isFavoriteChannel: track.isFavoriteChannel,
    channel: {
      id: track.channel.id,
      slug: track.channel.slug,
      displayName: track.channel.displayName,
      avatarUrl: track.channel.avatarUrl,
      accentColor: track.channel.accentColor,
      country: track.channel.country,
    },
    addedAt: normalizeDate(track.addedAt),
  };
}

function isMusicPlaylistLike(value: unknown): value is MusicPlaylist {
  if (!value || typeof value !== 'object') return false;
  const object = value as Record<string, unknown>;
  return (
    typeof object.id === 'string' &&
    typeof object.name === 'string' &&
    Array.isArray(object.items) &&
    (object.repeatMode === 'off' || object.repeatMode === 'all' || object.repeatMode === 'one') &&
    typeof object.shuffleEnabled === 'boolean' &&
    typeof object.createdAt === 'string' &&
    typeof object.updatedAt === 'string'
  );
}

function normalizePlaylist(playlist: MusicPlaylist): MusicPlaylist {
  return {
    id: playlist.id,
    name: normalizePlaylistName(playlist.name, DEFAULT_PLAYLIST_NAME_FALLBACK),
    description: typeof playlist.description === 'string' ? playlist.description : null,
    visibility: playlist.visibility === 'unlisted' ? 'unlisted' : 'private',
    shareToken: typeof playlist.shareToken === 'string' ? playlist.shareToken : null,
    publishedAt: typeof playlist.publishedAt === 'string' ? normalizeDate(playlist.publishedAt) : null,
    importSource: normalizeImportSource(playlist.importSource),
    items: playlist.items.filter(isMusicPlaylistTrackLike).map(normalizePlaylistTrack).slice(0, MAX_TRACKS_PER_PLAYLIST),
    repeatMode: playlist.repeatMode === 'off' || playlist.repeatMode === 'one' ? playlist.repeatMode : 'all',
    shuffleEnabled: playlist.shuffleEnabled === true,
    createdAt: normalizeDate(playlist.createdAt),
    updatedAt: normalizeDate(playlist.updatedAt),
  };
}

/**
 * Sanitize a persisted store blob (e.g. JSON.parse of a localStorage entry)
 * into a `MusicPlaylistStore`. Type-only sanitization for `activePlaylistId`:
 * preserves a deliberately-stored `null` so `pickHydratedActivePlaylistId`
 * can honor the orphan/implicit-queue branch. Validating the id against the
 * server-fetched playlists is the helper's job, not this function's.
 */
export function normalizeStore(value: unknown): MusicPlaylistStore {
  if (!value || typeof value !== 'object') {
    return {
      playlists: [],
      activePlaylistId: null,
      currentTrack: null,
      queueContext: null,
      repeatMode: 'all',
      shuffle: false,
      dismissedUntilExplicitPlay: false,
    };
  }
  const object = value as Record<string, unknown>;
  const playlists = Array.isArray(object.playlists)
    ? object.playlists.filter(isMusicPlaylistLike).map(normalizePlaylist).slice(0, MAX_PLAYLISTS)
    : [];
  const activePlaylistId = typeof object.activePlaylistId === 'string'
    ? object.activePlaylistId
    : null;
  const currentTrack = isMusicPlaylistTrackLike(object.currentTrack)
    ? normalizePlaylistTrack(object.currentTrack)
    : null;
  const queueContextRaw = object.queueContext;
  let queueContext: MusicQueueContext | null = null;
  if (queueContextRaw && typeof queueContextRaw === 'object') {
    const qcObj = queueContextRaw as Record<string, unknown>;
    if (Array.isArray(qcObj.items)) {
      const items = qcObj.items.filter(isMusicPlaylistTrackLike).map(normalizePlaylistTrack);
      queueContext = items.length > 0
        ? {
            items,
            sourceLabel: typeof qcObj.sourceLabel === 'string' ? qcObj.sourceLabel : null,
          }
        : null;
    }
  }
  const repeatMode = object.repeatMode === 'off' || object.repeatMode === 'one' ? object.repeatMode : 'all';
  return {
    playlists,
    activePlaylistId,
    currentTrack,
    queueContext,
    repeatMode,
    shuffle: object.shuffle === true,
    dismissedUntilExplicitPlay: object.dismissedUntilExplicitPlay === true,
  };
}

/**
 * Hydration: pick the active-playlist slot from the persisted store.
 *
 * 1. Stored id still resolves to a real playlist -> keep it.
 * 2. Stored id was deliberately null AND we have an implicit queue or live
 *    currentTrack -> honor the orphan state. Without this branch, falling
 *    through to (3) would silently re-bind the user's grid pick into one
 *    of their saved playlists and wipe the queueContext on the next line
 *    of the hydration effect.
 * 3. No store yet, or stored id was stale -> default to the first saved
 *    playlist so the rail has content on a fresh visit.
 */
export function pickHydratedActivePlaylistId(
  store: MusicPlaylistStore | null,
  nextPlaylists: readonly MusicPlaylist[],
): string | null {
  const storedActiveId = store?.activePlaylistId;
  if (typeof storedActiveId === 'string'
    && nextPlaylists.some((playlist) => playlist.id === storedActiveId)) {
    return storedActiveId;
  }
  if (store !== null
    && storedActiveId === null
    && (store.queueContext !== null || store.currentTrack !== null)) {
    return null;
  }
  return nextPlaylists[0]?.id ?? null;
}
