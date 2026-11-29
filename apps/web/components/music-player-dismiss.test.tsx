// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useLayoutEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MusicPlayerSlot } from './music-player-slot';
import { MusicPlaylistProvider, useMusicPlaylists } from './music-playlist-provider';
import { NowPlayingHero } from './music/now-playing-hero';
import { MiniPlayerStrip } from './music/mini-player-strip';
import { MusicPickerClient } from '@/app/[locale]/music/_music-picker-client';
import { ArtistPageClient } from '@/app/[locale]/music/artist/[slug]/_artist-client';
import { PlaylistDetail } from './music/playlist-detail';
import { KeyboardShortcutsTrigger } from './keyboard-shortcuts-trigger';
import { playbackBridge, usePlaybackState } from './music/playback-bridge';
import { listMusicPlaylistsAction } from '@/lib/actions/playlists';
import { setMusicPreferenceAction } from '@/lib/actions/music';
import { loadYouTubeIframeApi, type YouTubeIframePlayer, type YouTubePlayerConstructorOptions } from '@/lib/youtube/iframe-api';
import type { MusicPreferenceRow, MusicTrackRow } from '@/lib/music/queries';
import type { MusicPlaylist } from '@/lib/playlists/types';

const environment = vi.hoisted(() => ({
  pathname: '/en/music', userId: 'user-1' as string | null,
  // The saved preference now arrives with the rest of the startup state.
  preference: null as unknown,
}));
vi.mock('next/navigation', () => ({ usePathname: () => environment.pathname, useRouter: () => ({ refresh() {}, prefetch() {} }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => createElement('a', { href }, children),
}));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({ supabaseUserId: environment.userId, ready: true, musicPreference: environment.preference }),
}));
vi.mock('@/components/i18n-provider', () => ({ useI18n: () => ({ t: (key: string) => key, locale: 'en' }) }));
vi.mock('@/components/glass-backdrop', () => ({ GlassBackdrop: () => null }));
vi.mock('@/lib/actions/listening', () => ({ recordPlayAction: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/actions/music', () => ({
  getLocalMusicTrackAction: vi.fn(async () => null),
  setMusicPreferenceAction: vi.fn(async () => ({ ok: true })),
  setMusicResumeStateAction: vi.fn(async () => ({ ok: true })),
  recordPerformanceDurationAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/lib/actions/playlists', () => ({
  listMusicPlaylistsAction: vi.fn(),
  addMusicToPlaylistAction: vi.fn(), createMusicPlaylistAction: vi.fn(), deleteMusicPlaylistAction: vi.fn(),
  removeMusicFromPlaylistAction: vi.fn(), renameMusicPlaylistAction: vi.fn(), reorderMusicPlaylistAction: vi.fn(),
  updateMusicPlaylistSettingsAction: vi.fn(),
}));
vi.mock('@/lib/youtube/iframe-api', () => ({ loadYouTubeIframeApi: vi.fn() }));

const A: MusicTrackRow = {
  id: '11111111-1111-4111-8111-111111111111', platform: 'youtube', platformVideoId: 'video-a',
  title: 'A', thumbnailUrl: null, durationSeconds: 180, isFavoriteChannel: false,
  channel: { id: 'channel', slug: 'artist', displayName: 'Artist', avatarUrl: null, accentColor: null, country: null },
};
const B: MusicTrackRow = { ...A, id: '22222222-2222-4222-8222-222222222222', platformVideoId: 'video-b', title: 'B' };
const addedAt = '2026-09-07T00:00:00.000Z';
const playlist: MusicPlaylist = {
  id: 'saved-list', name: 'Saved list', description: null, visibility: 'private', shareToken: null,
  publishedAt: null, importSource: 'manual', items: [A, B].map((track) => ({ ...track, addedAt })),
  repeatMode: 'all', shuffleEnabled: false, createdAt: addedAt, updatedAt: addedAt,
};
const preference: MusicPreferenceRow = {
  performanceId: A.id, track: A, autoplayEnabled: false, volume: 60, resumePositionSeconds: 7,
};

// Real React/provider/slot/panel/hook/bridge/engine/adapter composition. Only
// external data, navigation and the remote YouTube implementation are mocked.
const commands: Array<{ kind: string; videoId: string; seconds: number }> = [];
const players: FakePlayer[] = [];
class FakePlayer implements YouTubeIframePlayer {
  private readonly iframe: HTMLIFrameElement;
  private videoId: string;
  private state = 5;
  private seconds = 0;
  private volume = 60;
  private muted = false;
  constructor(element: HTMLElement | string, private readonly options: YouTubePlayerConstructorOptions = {}) {
    if (!(element instanceof HTMLIFrameElement)) throw new Error('Expected the hosted iframe');
    this.iframe = element;
    this.videoId = new URL(element.src).pathname.split('/').pop()!;
    players.push(this);
    // Promise delivery is deliberately async; late callbacks still exercise
    // the real adapter cancellation and engine mount-identity guards.
    void Promise.resolve().then(() => options.events?.onReady?.({ target: this }));
  }
  emit(state: number, seconds = this.seconds) {
    this.state = state; this.seconds = seconds;
    this.options.events?.onStateChange?.({ target: this, data: state });
  }
  error(code: number) { this.options.events?.onError?.({ target: this, data: code }); }
  private command(kind: string) { commands.push({ kind, videoId: this.videoId, seconds: this.seconds }); }
  loadVideoById(value: string | { videoId: string; startSeconds?: number }) {
    this.videoId = typeof value === 'string' ? value : value.videoId;
    this.seconds = typeof value === 'string' ? 0 : value.startSeconds ?? 0;
    this.command('load'); this.emit(1);
  }
  cueVideoById(value: string | { videoId: string; startSeconds?: number }) {
    this.videoId = typeof value === 'string' ? value : value.videoId;
    this.seconds = typeof value === 'string' ? 0 : value.startSeconds ?? 0;
    this.command('cue'); this.emit(5);
  }
  playVideo() { this.command('play'); this.emit(1); }
  pauseVideo() { this.command('pause'); this.emit(2); }
  seekTo(seconds: number) { this.seconds = seconds; this.command('seek'); this.emit(this.state); }
  getPlayerState() { return this.state; }
  getCurrentTime() { return this.seconds; }
  getDuration() { return 180; }
  getVideoData() { return { video_id: this.videoId }; }
  getIframe() { return this.iframe; }
  setVolume(value: number) { this.volume = value; }
  getVolume() { return this.volume; }
  mute() { this.muted = true; }
  unMute() { this.muted = false; }
  isMuted() { return this.muted; }
  destroy() { this.command('destroy'); }
}

let surface: 'controls' | 'picker' | 'artist' | 'playlist' = 'controls';
let root: Root | null = null;
let host: HTMLDivElement;
let latestQueue: ReturnType<typeof useMusicPlaylists> | null = null;
let latestPlayback: ReturnType<typeof usePlaybackState> | null = null;
function Controls() {
  const queue = useMusicPlaylists();
  const playback = usePlaybackState();
  useLayoutEffect(() => { latestQueue = queue; latestPlayback = playback; });
  const track = queue.currentTrack ?? A;
  if (surface === 'picker') return <MusicPickerClient tracks={[A, B]} shuffleSeed="test"
    preference={environment.userId ? preference : { ...preference, track: null, performanceId: null }}
    localOnly={!environment.userId} canSavePlaylists={!!environment.userId} />;
  if (surface === 'artist') return <ArtistPageClient channel={A.channel} tracks={[A, B]}
    isAnonymous={!environment.userId} canSavePlaylists={!!environment.userId} musicPreference={preference} />;
  if (surface === 'playlist') return <PlaylistDetail onAddToPlaylist={() => {}} />;
  return <>
    <NowPlayingHero track={track} onAddToPlaylist={() => {}} />
    <MiniPlayerStrip track={{ ...track, addedAt }} />
  </>;
}
function queue() {
  if (!latestQueue) throw new Error('Queue is not mounted');
  return latestQueue;
}
function snapshot() {
  if (!window.__tsMusicDebug) throw new Error('Transport is not mounted');
  return window.__tsMusicDebug().snapshot;
}
function player() {
  const last = players.at(-1);
  if (!last) throw new Error('Player is not ready');
  return last;
}
function playCommands() { return commands.filter((command) => command.kind === 'play' || command.kind === 'load'); }
function render() {
  root!.render(<MusicPlaylistProvider><MusicPlayerSlot /><Controls /><KeyboardShortcutsTrigger /></MusicPlaylistProvider>);
}
async function mount(signedIn = true) {
  environment.userId = signedIn ? 'user-1' : null;
  root = createRoot(host);
  await act(async () => { render(); });
}
async function start(track = A, savedQueue = false) {
  await act(async () => {
    if (savedQueue) queue().playPlaylist(playlist.id, track.id);
    else queue().playTrackInQueue(track, [A, B], 'Test queue');
  });
  await act(async () => { playbackBridge.playTrack(track); });
  expect(snapshot().isPlaying).toBe(true);
}
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector);
  if (!button) throw new Error(`Missing button: ${selector}`);
  expect(button.disabled).toBe(false);
  await act(async () => { button.click(); });
}
async function close() { await click('button[aria-label="music.closePlayer"]'); }
async function navigate(pathname: string) {
  environment.pathname = pathname;
  await act(async () => { render(); });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  localStorage.clear(); localStorage.setItem('ts-music-debug', '1');
  environment.pathname = '/en/music'; surface = 'controls';
  commands.length = 0; players.length = 0; latestQueue = null; latestPlayback = null;
  environment.preference = preference;
  vi.mocked(listMusicPlaylistsAction).mockResolvedValue({ ok: true, data: { userId: 'user-1', playlists: [playlist] } });
  vi.mocked(loadYouTubeIframeApi).mockResolvedValue({ Player: FakePlayer });
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null; host.remove(); playbackBridge.cancelPendingPlay();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  localStorage.clear();
});

describe('MusicPlayer Close composition', () => {
  it('rejects a stale video-reveal action after failure detaches an unresponsive iframe', async () => {
    await mount(); await start();
    vi.spyOn(player(), 'pauseVideo').mockImplementation(() => {});
    await act(async () => { player().error(150); vi.advanceTimersByTime(1_500); });
    expect(snapshot()).toMatchObject({ attached: false, failure: 'unavailable' });
    expect(document.querySelector('.ts-music-hero button[aria-label="music.showVideo"]')).toBeNull();
    const before = commands.length;
    await act(async () => { playbackBridge.showVideo(A.id); });
    expect(document.querySelector('.ts-music-player')?.getAttribute('data-expanded')).toBe('false');
    expect(commands).toHaveLength(before);
  });

  it.each([false, true])('removes native-video recovery after dismissing a failed player (engaged=%s)', async (engaged) => {
    await mount();
    if (engaged) await start();
    await act(async () => { player().error(150); });
    const notice = () => document.querySelector('.ts-music-hero .ts-music-hero__alert');
    expect(notice()?.querySelector('button[aria-label="music.showVideo"]')).not.toBeNull();
    const position = snapshot().currentTime;

    await close();
    expect(snapshot()).toMatchObject({ attached: false, failure: 'unavailable', currentTime: position });
    expect(notice()?.querySelector('button[aria-label="music.showVideo"]')).toBeNull();
    expect(notice()?.textContent).not.toContain('Show the player for details');
    expect(notice()?.textContent).toContain('This video could not be loaded. Retry or open the original video.');
    expect(notice()?.querySelector('a')?.href).toBe('https://www.youtube.com/watch?v=video-a');

    await click('.ts-music-hero .ts-music-hero__alert button:first-of-type');
    expect(snapshot()).toMatchObject({ attached: true, isPlaying: true, failure: null, currentTime: position });
    await act(async () => { player().error(150); });
    expect(notice()?.querySelector('button[aria-label="music.showVideo"]')).not.toBeNull();
  });

  it.each(['hero', 'dock'])('%s failure opens the same native player without playback commands or saves', async (surface) => {
    await mount(); await start();
    await act(async () => { player().error(150); });
    expect(snapshot()).toMatchObject({ phase: 'error', failure: 'unavailable', intent: false });
    const failed = snapshot();
    const iframe = document.querySelector('.ts-music-player iframe');
    const before = commands.length;
    vi.mocked(setMusicPreferenceAction).mockClear();
    const container = surface === 'hero' ? '.ts-music-hero' : '.ts-music-player';
    await click(`${container} .ts-music-hero__alert button[aria-label="music.showVideo"]`);
    expect(document.querySelector('.ts-music-player')?.getAttribute('role')).toBe('dialog');
    expect(document.querySelector('.ts-music-player__stage')?.getAttribute('aria-hidden')).toBe('false');
    expect(document.querySelector('.ts-music-player__stage')?.hasAttribute('inert')).toBe(false);
    expect(document.querySelector('.ts-music-player iframe')).toBe(iframe);
    expect(commands).toHaveLength(before);
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(failed);
    expect(window.__tsMusicDebug?.().events.some((event) => event.event === 'youtube-error:150')).toBe(true);
    await click('button[aria-label="music.collapsePlayer"]');
    expect(document.querySelector('.ts-music-player iframe')).toBe(iframe);
    expect(commands).toHaveLength(before);
    // Retry remains an explicit play action, and the new player can recover.
    await click('.ts-music-hero .ts-music-hero__alert button:first-of-type');
    expect(snapshot()).toMatchObject({ isPlaying: true, failure: null, trackId: A.id });
  });

  it('ignores a request to reveal a different track and keeps the active transport untouched', async () => {
    await mount(); await start();
    const before = commands.length;
    await act(async () => { playbackBridge.showVideo(B.id); });
    expect(document.querySelector('.ts-music-player')?.getAttribute('data-expanded')).toBe('false');
    expect(commands).toHaveLength(before);
    expect(snapshot()).toMatchObject({ trackId: A.id, isPlaying: true });
  });

  it('opens artwork and optional video without starting playback or replacing the ready iframe', async () => {
    await mount();
    const iframe = document.querySelector('.ts-music-player iframe');
    const before = commands.length;
    expect(document.querySelector('.ts-music-player')?.getAttribute('data-expanded')).toBe('false');
    expect(document.querySelector('.ts-music-player__stage')?.hasAttribute('inert')).toBe(true);
    await click('button[aria-label="music.expandPlayer"]');
    expect(document.querySelector('.ts-music-player')?.getAttribute('role')).toBe('dialog');
    await click('.ts-music-player__video-toggle');
    expect(document.querySelector('.ts-music-player__stage')?.getAttribute('aria-hidden')).toBe('false');
    expect(document.querySelector('.ts-music-player__stage')?.hasAttribute('inert')).toBe(false);
    await click('.ts-music-player__video-toggle');
    await click('button[aria-label="music.collapsePlayer"]');
    expect(document.querySelector('.ts-music-player iframe')).toBe(iframe);
    expect(snapshot()).toMatchObject({ ready: true, engaged: false, intent: false, currentTime: 7 });
    expect(commands).toHaveLength(before);
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
  });

  it('changes songs from the expanded queue once and collapses without pausing or remounting', async () => {
    await mount(); await start(A, true);
    const iframe = document.querySelector('.ts-music-player iframe');
    vi.mocked(setMusicPreferenceAction).mockClear();
    await click('.ts-music-player__actions button[aria-label="music.queueLabel"]');
    expect(snapshot().isPlaying).toBe(true);
    await click('.ts-music-player__queue .ts-music-queue__list li:nth-child(2) button');
    expect(snapshot()).toMatchObject({ trackId: B.id, isPlaying: true, currentTime: 0 });
    expect(queue().activePlaylistId).toBe(playlist.id);
    expect(setMusicPreferenceAction).toHaveBeenCalledTimes(1);
    await click('button[aria-label="music.collapsePlayer"]');
    expect(document.querySelector('.ts-music-player iframe')).toBe(iframe);
    expect(snapshot().isPlaying).toBe(true);
    await click('.ts-music-player__actions button[aria-label="music.queueLabel"]');
    await close();
    await start(B, true);
    expect(document.querySelector('.ts-music-player')?.getAttribute('data-queue-open')).toBe('false');
    expect(document.querySelector('.ts-music-player')?.getAttribute('data-expanded')).toBe('false');
  });

  it.each(['page', 'native'])('%s first Play adopts a prepared preview and saves its selection once', async (source) => {
    surface = 'picker';
    environment.preference = { ...preference, track: null, performanceId: null };
    await mount();
    expect(snapshot()).toMatchObject({ ready: true, engaged: false });
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
    if (source === 'page') await click('.ts-music-hero__playbtn');
    else await act(async () => {
      player().emit(1, 0.25); vi.advanceTimersByTime(250);
      player().emit(1, 0.5); vi.advanceTimersByTime(250);
      player().emit(1, 0.75); vi.advanceTimersByTime(250);
    });
    expect(snapshot()).toMatchObject({ engaged: true, isPlaying: true, trackId: queue().currentTrack?.id });
    expect(setMusicPreferenceAction).toHaveBeenCalledTimes(1);
  });

  it('readies a saved song silently before the page Play gesture', async () => {
    await mount();
    expect(snapshot()).toMatchObject({ ready: true, engaged: false, intent: false, currentTime: 7 });
    expect(playCommands()).toHaveLength(0);
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
    await click('.ts-music-hero__playbtn');
    expect(snapshot().isPlaying).toBe(true);
    expect(playCommands().map((command) => command.kind)).toEqual(['play']);
  });

  it.each(['picker', 'artist'] as const)('%s card selects in the click and saves once', async (page) => {
    await mount(); await start(A, true);
    await click('.ts-music-hero__playbtn');
    surface = page;
    await act(async () => { render(); });
    vi.mocked(setMusicPreferenceAction).mockClear();
    const card = [...document.querySelectorAll('.ts-music-card')].find((card) => card.textContent?.includes('B'));
    const button = card?.querySelector<HTMLButtonElement>('button');
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
      expect(playCommands().at(-1)?.videoId).toBe(B.platformVideoId);
      expect(snapshot().trackId).toBe(B.id);
    });
    expect(snapshot().isPlaying).toBe(true);
    expect(setMusicPreferenceAction).toHaveBeenCalledTimes(1);
    expect(queue().activePlaylistId).toBe(page === 'artist' ? null : playlist.id);
  });

  it('cold anonymous grid prepares a paused player before the first selection', async () => {
    surface = 'picker'; await mount(false);
    expect(players).toHaveLength(1);
    expect(snapshot()).toMatchObject({ ready: true, engaged: false, isPlaying: false });
    expect(playCommands()).toHaveLength(0);
    await click('.ts-music-grid .ts-music-card button');
    expect(players).toHaveLength(1);
    expect(snapshot()).toMatchObject({ trackId: queue().currentTrack?.id, isPlaying: true });
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
  });

  it('saved-playlist Play starts a paused controller even when its first track is unchanged', async () => {
    surface = 'playlist'; await mount();
    await act(async () => { queue().setActivePlaylist(playlist.id); });
    await click('.ts-music-pl__hero-actions .ts-btn--primary');
    expect(snapshot()).toMatchObject({ trackId: A.id, isPlaying: true });
    expect(queue().activePlaylistId).toBe(playlist.id);
  });

  it('starts a prepared selection synchronously without restoring the previous playlist', async () => {
    await mount(); await start(A, true);
    await click('.ts-music-hero__playbtn');
    vi.mocked(setMusicPreferenceAction).mockClear();
    await act(async () => {
      queue().playTrackInQueue(B, [B, A], 'Artist queue');
      playbackBridge.playTrack(B, { selection: 'prepared' });
      // Before React commits, commands must already address B.
      expect(playCommands().at(-1)?.videoId).toBe(B.platformVideoId);
    });
    expect(queue().activePlaylistId).toBeNull();
    expect(queue().queueSourceLabel).toBe('Artist queue');
    expect(snapshot()).toMatchObject({ trackId: B.id, isPlaying: true });
    expect(setMusicPreferenceAction).toHaveBeenCalledTimes(1);
  });

  it('does not duplicate a picker-owned preference save during a synchronous selection', async () => {
    await mount(); await start();
    vi.mocked(setMusicPreferenceAction).mockClear();
    await act(async () => {
      queue().playTrackInQueue(B, [B, A], 'Picker');
      playbackBridge.playTrack(B, { selection: 'persisted' });
    });
    expect(snapshot()).toMatchObject({ trackId: B.id, isPlaying: true });
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
  });

  it.each([
    { from: A, key: ']', to: B },
    { from: B, key: '[', to: A },
  ])('keyboard $key starts the selected track after Pause', async ({ from, key, to }) => {
    await mount(); await start(from);
    await click('.ts-music-hero__playbtn');
    expect(snapshot().intent).toBe(false);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key })); });
    expect(queue().currentTrack?.id).toBe(to.id);
    expect(snapshot()).toMatchObject({ trackId: to.id, isPlaying: true });
  });

  it.each([false, true])('Next promotes BGM and saves only the selected track (signed in: %s)', async (signedIn) => {
    await mount(signedIn);
    await act(async () => { queue().playTrackInQueue(A, [A, B], 'Test queue'); });
    await navigate('/en');
    vi.mocked(setMusicPreferenceAction).mockClear();
    await click('.ts-music-player button[aria-label="music.next"]');
    expect(snapshot()).toMatchObject({ trackId: B.id, isPlaying: true });
    expect(JSON.parse(localStorage.getItem('tsubaki:devMusicPreference:v1')!)).toMatchObject({
      performanceId: B.id, autoplayEnabled: true,
    });
    expect(vi.mocked(setMusicPreferenceAction).mock.calls).toEqual(signedIn
      ? [[{ performanceId: B.id, autoplayEnabled: true, volume: 60 }]] : []);
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(setMusicPreferenceAction).toHaveBeenCalledTimes(signedIn ? 1 : 0);
  });

  it.each([['same', A], ['different', B]] as const)('keeps Close dismissed with a %s saved-preference identity', async (_name, track) => {
    await mount(); await start(track);
    const oldPlayer = player();
    const before = playCommands().length;
    await close();
    await act(async () => {
      oldPlayer.emit(1, 80);
      queue().seedQueueIfOrphan(A, [A, B], 'Stale preference');
      vi.advanceTimersByTime(6_000);
    });
    await navigate('/playlist'); await navigate('/en/music');
    expect(document.querySelector('.ts-music-player')).toBeNull();
    expect(snapshot()).toMatchObject({ attached: false, intent: false, trackId: A.id });
    expect(queue().currentTrack).toBeNull();
    expect(queue().queueItems.map((item) => item.id)).toEqual([A.id, B.id]);
    expect(playCommands()).toHaveLength(before);
  });

  for (const surface of [
    { name: 'hero', play: '.ts-music-hero__playbtn', next: '.ts-music-hero button[aria-label="music.next"]' },
    { name: 'mini', play: '.ts-music-mini__play', next: '.ts-music-mini button[aria-label="music.next"]' },
  ]) {
    it.each([false, true])(`${surface.name} Close -> same-track Play restores the cursor and resume (saved queue: %s)`, async (savedQueue) => {
      await mount(); await start(A, savedQueue);
      await act(async () => { player().emit(1, 60); });
      await close();
      expect(latestPlayback?.trackId).toBe(A.id);
      expect(queue().currentTrack).toBeNull();
      expect(queue().canGoNext).toBe(false);
      const before = playCommands().length;
      vi.mocked(setMusicPreferenceAction).mockClear();
      await click(surface.play);
      expect(queue().currentTrack?.id).toBe(A.id);
      expect(queue().activePlaylistId).toBe(savedQueue ? playlist.id : null);
      expect(queue().queueItems.map((item) => item.id)).toEqual([A.id, B.id]);
      expect(queue().canGoNext).toBe(true);
      expect(queue().canGoPrevious).toBe(true);
      expect(snapshot()).toMatchObject({ currentTime: 60, isPlaying: true });
      expect(playCommands().slice(before)).toEqual([{ kind: 'load', videoId: A.platformVideoId, seconds: 60 }]);
      // One existing preference write per explicit reopen, never per sample.
      expect(setMusicPreferenceAction).toHaveBeenCalledTimes(1);
      await click(surface.next);
      expect(queue().currentTrack?.id).toBe(B.id);
      expect(snapshot()).toMatchObject({ trackId: B.id, isPlaying: true });
    });
  }

  it('restores the fallback cursor when explicitly playing after a different track was dismissed', async () => {
    await mount(); await start(B); await close();
    await click('.ts-music-hero__playbtn');
    expect(queue().currentTrack?.id).toBe(A.id);
    expect(queue().canGoNext).toBe(true);
    expect(snapshot()).toMatchObject({ trackId: A.id, isPlaying: true });
  });

  it('keeps targeted Play working when an anonymous Close unmounts the controller', async () => {
    await mount(false); await start(A); await close();
    expect(latestPlayback?.trackId).toBeNull();
    await click('.ts-music-mini__play');
    expect(queue().currentTrack?.id).toBe(A.id);
    expect(queue().canGoNext).toBe(true);
    expect(snapshot().isPlaying).toBe(true);
  });

  it('does not treat ordinary Pause/resume as dismissal or rewrite the queue/preference', async () => {
    await mount(); await start(A);
    await act(async () => { player().emit(1, 60); });
    const cursor = queue().currentTrack;
    const iframe = player().getIframe();
    const loads = commands.filter((command) => command.kind === 'load').length;
    vi.mocked(setMusicPreferenceAction).mockClear();
    await click('.ts-music-hero__playbtn');
    expect(snapshot().intent).toBe(false);
    await click('.ts-music-hero__playbtn');
    expect(snapshot()).toMatchObject({ currentTime: 60, isPlaying: true });
    expect(queue().currentTrack).toBe(cursor);
    expect(player().getIframe()).toBe(iframe);
    expect(commands.filter((command) => command.kind === 'load')).toHaveLength(loads);
    expect(setMusicPreferenceAction).not.toHaveBeenCalled();
  });

  it('does not promote a paused prop-driven selection to Play based on historical engagement', async () => {
    await mount(); await start(A);
    await click('.ts-music-hero__playbtn');
    const before = playCommands().length;
    await act(async () => { queue().playTrack(B); });
    expect(snapshot()).toMatchObject({ trackId: B.id, intent: false });
    expect(playCommands()).toHaveLength(before);
    // Picker-style explicit Play still starts the newly selected track.
    await act(async () => { playbackBridge.play(); });
    expect(snapshot()).toMatchObject({ trackId: B.id, isPlaying: true });
  });

  it('preserves the live position across route parking rather than restoring the stale preference', async () => {
    await mount(); await start(A);
    await act(async () => { player().emit(1, 60); });
    await navigate('/en/watch/youtube/video-a');
    expect(snapshot()).toMatchObject({ attached: false, currentTime: 60, engaged: true });
    const before = playCommands().length;
    await navigate('/en/music');
    expect(snapshot()).toMatchObject({ currentTime: 60, isPlaying: true });
    expect(playCommands().slice(before)).toEqual([{ kind: 'load', videoId: A.platformVideoId, seconds: 60 }]);
  });

  it('does not resume an explicitly paused player on route return', async () => {
    await mount(); await start(A);
    await act(async () => { player().emit(1, 60); });
    await click('.ts-music-hero__playbtn');
    const before = playCommands().length;
    await navigate('/en/watch/youtube/video-a'); await navigate('/en/music');
    expect(snapshot()).toMatchObject({ attached: false, intent: false, currentTime: 60 });
    expect(playCommands()).toHaveLength(before);
  });
});
