import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MusicPickerClient } from './_music-picker-client';
import type { MusicTrackRow } from '@/lib/music/queries';

const state = vi.hoisted(() => ({
  save: vi.fn(), refresh: vi.fn(), playQueue: vi.fn(), playTrack: vi.fn(), playPlaylist: vi.fn(),
  bridgePlayTrack: vi.fn(), localWrite: vi.fn(), tasks: [] as Promise<unknown>[],
  playlists: [] as Array<{ id: string; items: MusicTrackRow[] }>,
  setters: [] as Array<ReturnType<typeof vi.fn>>,
}));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: (value: unknown) => ({ current: value }),
  useState: (initial: unknown) => {
    const set = vi.fn();
    state.setters.push(set);
    return [typeof initial === 'function' ? initial() : initial, set];
  },
  useTransition: () => [false, (fn: () => Promise<unknown>) => { state.tasks.push(fn()); }],
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: state.refresh }) }));
vi.mock('@/lib/actions/music', () => ({ setMusicPreferenceAction: state.save }));
vi.mock('@/lib/music/local-pref', () => ({ readLocalMusicPreference: () => ({ performanceId: null, autoplayEnabled: false, volume: 60 }), writeLocalMusicPreference: state.localWrite }));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/music/playback-bridge', () => ({ usePlaybackState: () => ({ trackId: null, isPlaying: false }), playbackBridge: { playTrack: state.bridgePlayTrack } }));
vi.mock('@/components/music-playlist-provider', () => ({ useMusicPlaylists: () => ({
  currentTrack: null, playlists: state.playlists, activePlaylist: null, activePlaylistId: null,
  playTrackInQueue: state.playQueue, playTrack: state.playTrack, playPlaylist: state.playPlaylist,
}) }));
vi.mock('@/components/console/icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/hoverable-link', () => ({ HoverableLink: 'HoverableLink' }));
vi.mock('@/components/music/now-playing-hero', () => ({ NowPlayingHero: 'NowPlayingHero' }));
vi.mock('@/components/music/queue-rail', () => ({ QueueRail: 'QueueRail' }));
vi.mock('@/components/music/add-to-playlist-popover', () => ({ AddToPlaylistPopover: 'AddToPlaylistPopover' }));
vi.mock('@/components/music/saved-playlists-shelf', () => ({ SavedPlaylistsShelf: 'SavedPlaylistsShelf' }));
vi.mock('@/components/music/track-card', () => ({ TrackCard: 'TrackCard' }));

function find(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) { const match = find(child, type); if (match) return match; }
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === type) return node;
    return find(node.props.children as ReactNode, type);
  }
}
const track: MusicTrackRow = { id: 'track', platform: 'youtube', platformVideoId: 'video', title: 'Song', thumbnailUrl: null, durationSeconds: 200, isFavoriteChannel: true, channel: { id: 'channel', slug: 'channel', displayName: 'Channel', avatarUrl: null, accentColor: null, country: 'JP' } };
const preference = { performanceId: null, autoplayEnabled: false, volume: 60, resumePositionSeconds: 0, track: null };
function render(localOnly = false) {
  return MusicPickerClient({ tracks: [track], preference, shuffleSeed: 'stable', localOnly, canSavePlaylists: !localOnly });
}
beforeEach(() => {
  vi.clearAllMocks(); state.tasks.length = 0; state.playlists.length = 0; state.setters.length = 0;
  state.save.mockResolvedValue({ ok: true });
  vi.stubGlobal('window', { setTimeout: vi.fn() });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('music picker saves without a duplicate route refresh', () => {
  it('persists a grid pick once and preserves the implicit queue', async () => {
    (find(render(), 'TrackCard')!.props.onPlay as () => void)();
    await Promise.all(state.tasks);
    expect(state.save).toHaveBeenCalledTimes(1);
    expect(state.save).toHaveBeenCalledWith({ performanceId: 'track', autoplayEnabled: false, volume: 60 });
    expect(state.playQueue).toHaveBeenCalledWith(track, [track], 'music.exploreSource');
    expect(state.bridgePlayTrack).toHaveBeenCalledTimes(1);
    expect(state.bridgePlayTrack).toHaveBeenCalledWith(track, { selection: 'persisted' });
    expect(window.setTimeout).not.toHaveBeenCalled();
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('persists a queue pick without explicitly requesting another render', async () => {
    (find(render(), 'QueueRail')!.props.onTrackPicked as (row: MusicTrackRow) => void)(track);
    await Promise.all(state.tasks);
    expect(state.save).toHaveBeenCalledTimes(1);
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('starts a saved playlist and persists its first track without a second render', async () => {
    state.playlists.push({ id: 'saved', items: [track] });
    (find(render(), 'SavedPlaylistsShelf')!.props.onPlay as (id: string) => void)('saved');
    await Promise.all(state.tasks);
    expect(state.playPlaylist).toHaveBeenCalledWith('saved');
    expect(state.save).toHaveBeenCalledTimes(1);
    expect(state.bridgePlayTrack).toHaveBeenCalledTimes(1);
    expect(state.bridgePlayTrack).toHaveBeenCalledWith(track, { selection: 'persisted' });
    expect(window.setTimeout).not.toHaveBeenCalled();
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('does not refresh or retry on an action error', async () => {
    state.save.mockResolvedValue({ ok: false, error: 'unavailable' });
    (find(render(), 'TrackCard')!.props.onPlay as () => void)();
    await Promise.all(state.tasks);
    expect(state.save).toHaveBeenCalledTimes(1);
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('keeps anonymous picks local and uses the existing queue', async () => {
    (find(render(true), 'TrackCard')!.props.onPlay as () => void)();
    expect(state.save).not.toHaveBeenCalled();
    expect(state.localWrite).toHaveBeenCalledTimes(1);
    expect(state.playQueue).toHaveBeenCalledTimes(1);
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('offers the first catalog track for paused preparation without saving a preference', () => {
    const html = render();
    expect(find(html, 'NowPlayingHero')!.props.track).toEqual(track);
    // Offered, not chosen: the hero must not announce it as "now playing".
    expect(find(html, 'NowPlayingHero')!.props.suggested).toBe(true);
    expect(find(html, 'QueueRail')!.props.currentTrack).toEqual(track);
    expect(state.save).not.toHaveBeenCalled();
    expect(state.bridgePlayTrack).not.toHaveBeenCalled();
  });

  it('treats a saved preference as a real choice', () => {
    const html = MusicPickerClient({ tracks: [track], preference: { ...preference, performanceId: track.id, track }, shuffleSeed: 'stable' });
    expect(find(html, 'NowPlayingHero')!.props.suggested).toBe(false);
  });

  it('translates action failures instead of showing server text', async () => {
    state.save.mockResolvedValue({ ok: false, error: 'UNAVAILABLE' });
    (find(render(), 'TrackCard')!.props.onPlay as () => void)();
    await Promise.all(state.tasks);
    const calls = state.setters.flatMap((set) => set.mock.calls.flat());
    expect(calls).toContain('music.errorUnavailable');
    expect(calls).not.toContain('UNAVAILABLE');
  });
});
