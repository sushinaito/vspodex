import { describe, expect, it } from 'vitest';
import {
  normalizeStore,
  pickHydratedActivePlaylistId,
  type MusicPlaylistStore,
} from './music-playlist-hydration';
import type {
  MusicPlaylist,
  MusicPlaylistTrack,
  MusicQueueContext,
} from '@/lib/playlists/types';

function playlist(id: string): MusicPlaylist {
  return {
    id,
    name: id,
    description: null,
    visibility: 'private',
    shareToken: null,
    publishedAt: null,
    importSource: 'manual',
    items: [],
    repeatMode: 'all',
    shuffleEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function track(id: string): MusicPlaylistTrack {
  return {
    id,
    platform: 'youtube',
    platformVideoId: id,
    title: id,
    thumbnailUrl: null,
    durationSeconds: 180,
    isFavoriteChannel: false,
    channel: {
      id: 'c',
      slug: 'c',
      displayName: 'C',
      avatarUrl: null,
      accentColor: null,
      country: null,
    },
    addedAt: '2026-01-01T00:00:00.000Z',
  };
}

function queueContext(ids: string[]): MusicQueueContext {
  return { items: ids.map(track), sourceLabel: 'shelf' };
}

function store(overrides: Partial<MusicPlaylistStore>): MusicPlaylistStore {
  return {
    playlists: [],
    activePlaylistId: null,
    currentTrack: null,
    queueContext: null,
    repeatMode: 'all',
    shuffle: false,
    dismissedUntilExplicitPlay: false,
    ...overrides,
  };
}

describe('pickHydratedActivePlaylistId', () => {
  it('keeps the stored id when it still resolves', () => {
    const result = pickHydratedActivePlaylistId(
      store({ activePlaylistId: 'p2' }),
      [playlist('p1'), playlist('p2')],
    );
    expect(result).toBe('p2');
  });

  it('falls back to the first playlist when the stored id is stale', () => {
    const result = pickHydratedActivePlaylistId(
      store({ activePlaylistId: 'gone' }),
      [playlist('p1'), playlist('p2')],
    );
    expect(result).toBe('p1');
  });

  it('falls back to the first playlist when no store has been written yet', () => {
    expect(pickHydratedActivePlaylistId(null, [playlist('p1')])).toBe('p1');
  });

  it('returns null when there are no playlists at all', () => {
    expect(pickHydratedActivePlaylistId(null, [])).toBeNull();
  });

  // The orphan-preservation case: user picked a track from the grid via
  // playTrackInQueue, which sets activePlaylistId=null and seeds a
  // queueContext. Without this branch, hydration would re-bind the orphan
  // into nextPlaylists[0] and the next setQueueContext call would wipe the
  // implicit queue — silently turning the played track into a true orphan.
  it('honors a deliberately-null active id when an implicit queue is stored', () => {
    const result = pickHydratedActivePlaylistId(
      store({
        activePlaylistId: null,
        currentTrack: track('a'),
        queueContext: queueContext(['a', 'b', 'c']),
      }),
      [playlist('p1'), playlist('p2')],
    );
    expect(result).toBeNull();
  });

  // Same protection when the queueContext is missing but a currentTrack is
  // still around — e.g. a single-shot pick recovered by the queue-rail's
  // seedQueueIfOrphan effect on the next mount.
  it('honors a deliberately-null active id when a currentTrack is stored without a queue', () => {
    const result = pickHydratedActivePlaylistId(
      store({
        activePlaylistId: null,
        currentTrack: track('a'),
      }),
      [playlist('p1')],
    );
    expect(result).toBeNull();
  });

  // No track and no queue means the user just doesn't have a session; we
  // should NOT honor the null — fall through to the first-playlist default
  // so the rail isn't empty for someone who has saved playlists.
  it('does not honor null when the store has neither a track nor a queue', () => {
    const result = pickHydratedActivePlaylistId(
      store({ activePlaylistId: null }),
      [playlist('p1'), playlist('p2')],
    );
    expect(result).toBe('p1');
  });
});

describe('normalizeStore', () => {
  // Regression: normalizeStore used to clobber a deliberately-stored null
  // activePlaylistId to playlists[0].id whenever any playlist was persisted,
  // so pickHydratedActivePlaylistId never saw the null and the orphan branch
  // could not fire. Type-only sanitization here lets the helper own the
  // policy.
  it('preserves a deliberately-null activePlaylistId even when playlists are persisted', () => {
    const persisted = {
      playlists: [playlist('p1')],
      activePlaylistId: null,
      currentTrack: track('a'),
      queueContext: queueContext(['a', 'b', 'c']),
      repeatMode: 'all',
      shuffle: false,
    };
    const result = normalizeStore(JSON.parse(JSON.stringify(persisted)));
    expect(result.activePlaylistId).toBeNull();
    expect(result.queueContext).not.toBeNull();
    expect(result.currentTrack).not.toBeNull();
  });

  it('preserves a stored string activePlaylistId without validating against persisted playlists', () => {
    // The helper validates against the server-fetched nextPlaylists; this
    // function should only sanitize the type.
    const result = normalizeStore({
      playlists: [],
      activePlaylistId: 'p-abc',
      repeatMode: 'all',
      shuffle: false,
    });
    expect(result.activePlaylistId).toBe('p-abc');
  });

  it('coerces non-string activePlaylistId values to null', () => {
    const result = normalizeStore({
      playlists: [],
      activePlaylistId: 42,
      repeatMode: 'all',
      shuffle: false,
    });
    expect(result.activePlaylistId).toBeNull();
  });

  // End-to-end: writing the persisted blob → JSON.parse → normalizeStore →
  // pickHydratedActivePlaylistId is the exact pipeline the hydration effect
  // runs on mount. This guards the path the per-helper unit tests cannot
  // reach on their own.
  it('honors an implicit-queue null through the full normalize → pick pipeline', () => {
    const persisted = {
      playlists: [playlist('p1'), playlist('p2')],
      activePlaylistId: null,
      currentTrack: track('a'),
      queueContext: queueContext(['a', 'b', 'c']),
      repeatMode: 'all',
      shuffle: false,
    };
    const normalized = normalizeStore(JSON.parse(JSON.stringify(persisted)));
    const serverPlaylists = [playlist('p1'), playlist('p2')];
    expect(pickHydratedActivePlaylistId(normalized, serverPlaylists)).toBeNull();
  });
});
