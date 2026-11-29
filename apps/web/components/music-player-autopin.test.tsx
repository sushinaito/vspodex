// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MusicPlayerSlot } from './music-player-slot';
import { MusicPlaylistProvider } from './music-playlist-provider';
import { MusicPickerClient } from '@/app/[locale]/music/_music-picker-client';
import { useStableThumb } from './music/use-stable-thumb';
import { LOCAL_MUSIC_PREFERENCE_STORAGE_KEY } from '@/lib/music/local-pref';
import { loadYouTubeIframeApi, type YouTubeIframePlayer, type YouTubePlayerConstructorOptions } from '@/lib/youtube/iframe-api';
import type { MusicPreferenceRow, MusicTrackRow } from '@/lib/music/queries';

const env = vi.hoisted(() => ({
  pathname: '/en/music',
  userId: null as string | null,
  preference: null as MusicPreferenceRow | null,
  exposureCalls: [] as Array<{ feature: string; active: boolean }>,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => env.pathname,
  useRouter: () => ({ refresh() {}, prefetch() {} }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => createElement('a', { href }, children),
}));
vi.mock('@/components/auth/viewer-provider', () => ({
  useViewer: () => ({ supabaseUserId: env.userId, ready: true, musicPreference: env.preference }),
}));
vi.mock('@/components/i18n-provider', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/glass-backdrop', () => ({ GlassBackdrop: () => null }));
vi.mock('@/lib/usage/exposure', () => ({
  useUsageExposure: (feature: string, active: boolean) => {
    env.exposureCalls.push({ feature, active });
  },
}));
vi.mock('@/lib/actions/listening', () => ({ recordPlayAction: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/actions/music', () => ({
  getLocalMusicTrackAction: vi.fn(async () => null),
  setMusicPreferenceAction: vi.fn(async () => ({ ok: true })),
  setMusicResumeStateAction: vi.fn(async () => ({ ok: true })),
  recordPerformanceDurationAction: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/lib/actions/playlists', () => ({
  listMusicPlaylistsAction: vi.fn(async () => ({ ok: true, data: { userId: 'u1', playlists: [] } })),
  addMusicToPlaylistAction: vi.fn(), createMusicPlaylistAction: vi.fn(), deleteMusicPlaylistAction: vi.fn(),
  removeMusicFromPlaylistAction: vi.fn(), renameMusicPlaylistAction: vi.fn(), reorderMusicPlaylistAction: vi.fn(),
  updateMusicPlaylistSettingsAction: vi.fn(),
}));
vi.mock('@/lib/youtube/iframe-api', () => ({ loadYouTubeIframeApi: vi.fn() }));

const TRACK_A: MusicTrackRow = {
  id: '11111111-1111-4111-8111-111111111111',
  platform: 'youtube',
  platformVideoId: 'VQvbdJB8aD8',
  title: 'Song A',
  thumbnailUrl: 'https://i.ytimg.com/vi/VQvbdJB8aD8/hqdefault.jpg',
  durationSeconds: 180,
  isFavoriteChannel: false,
  channel: { id: 'ch-1', slug: 'artist-a', displayName: 'Artist A', avatarUrl: null, accentColor: null, country: null },
};
const TRACK_B: MusicTrackRow = {
  ...TRACK_A,
  id: '22222222-2222-4222-8222-222222222222',
  platformVideoId: 'bbbbbbbbbbb',
  title: 'Song B',
};
const EMPTY_PREF: MusicPreferenceRow = {
  performanceId: null,
  track: null,
  autoplayEnabled: false,
  volume: 60,
  resumePositionSeconds: 0,
};

class FakeYouTubePlayer implements YouTubeIframePlayer {
  private state = 5;
  private videoId: string;
  private readonly iframe: HTMLIFrameElement;
  constructor(el: HTMLElement | string, private readonly options: YouTubePlayerConstructorOptions = {}) {
    this.iframe = (typeof el === 'string' ? document.getElementById(el) : el) as HTMLIFrameElement;
    this.videoId = new URL(this.iframe.src).pathname.split('/').pop()!;
    void Promise.resolve().then(() => options.events?.onReady?.({ target: this }));
  }
  loadVideoById(v: string | { videoId: string }) {
    this.videoId = typeof v === 'string' ? v : v.videoId;
    this.state = 1;
    this.options.events?.onStateChange?.({ target: this, data: 1 });
  }
  cueVideoById(v: string | { videoId: string }) {
    this.videoId = typeof v === 'string' ? v : v.videoId;
    this.state = 5;
    this.options.events?.onStateChange?.({ target: this, data: 5 });
  }
  playVideo() {
    this.state = 1;
    this.options.events?.onStateChange?.({ target: this, data: 1 });
  }
  pauseVideo() {
    this.state = 2;
    this.options.events?.onStateChange?.({ target: this, data: 2 });
  }
  seekTo() {}
  getPlayerState() { return this.state; }
  getCurrentTime() { return 0; }
  getDuration() { return 180; }
  getVideoData() { return { video_id: this.videoId }; }
  getIframe() { return this.iframe; }
  setVolume() {}
  getVolume() { return 60; }
  mute() {}
  unMute() {}
  isMuted() { return false; }
  destroy() {}
}

/**
 * Failure modes & expected outcomes for BGM auto-pinning & mobile double player:
 * 1. Visiting `/music` without pressing Play must NOT write localStorage, must hide the
 *    duplicate persistent bar chrome (`data-chrome-hidden="true"`), and must still keep
 *    the prepared YouTube iframe mounted in `.ts-music-player__stage` (WebKit invariant).
 * 2. Navigating from `/music` to `/` without pressing Play must NOT mount `.ts-music-player`
 *    or fire `useUsageExposure('music', true)` on `/`.
 * 3. After explicit Play on `/music`, localStorage IS written and navigating to `/` keeps
 *    `.ts-music-player` mounted with visible bar chrome (`data-chrome-hidden="false"`).
 * 4. CSS hiding mobile `/music` duplicate bar chrome must NEVER apply `display: none` to
 *    `.ts-music-player` or `.ts-music-player__stage` (`music_mobile_hidden_iframe_blocks_start.md`).
 * 5. `useStableThumb` falls back cleanly from 404 `maxresdefault.jpg` even when error happened
 *    before React hydration (`img.complete && img.naturalWidth === 0`).
 */
describe('BGM engaged-only persistence & WebKit iframe invariants', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
      unobserve() {}
    });
    vi.mocked(loadYouTubeIframeApi).mockResolvedValue({ Player: FakeYouTubePlayer });
    localStorage.clear();
    env.pathname = '/en/music';
    env.userId = null;
    env.preference = null;
    env.exposureCalls = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = null;
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  function renderTree(withPicker: boolean) {
    root!.render(
      <MusicPlaylistProvider>
        <MusicPlayerSlot />
        {withPicker ? (
          <MusicPickerClient
            tracks={[TRACK_A, TRACK_B]}
            preference={EMPTY_PREF}
            shuffleSeed="seed-1"
            localOnly
            canSavePlaylists={false}
          />
        ) : null}
      </MusicPlaylistProvider>,
    );
  }

  it('does not write localStorage or pin global bar across routes when visiting /music without Play', async () => {
    await act(async () => { renderTree(true); });

    // LocalStorage must remain clean (no auto-persisted track merely from visiting /music).
    expect(localStorage.getItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY)).toBeNull();
    const playlistStoreRaw = localStorage.getItem('tsubaki:musicPlaylists:v1');
    if (playlistStoreRaw) {
      expect(JSON.parse(playlistStoreRaw).currentTrack).toBeNull();
    }

    // On /music, the prepared iframe stays rendered offscreen while bar chrome is hidden.
    const panel = document.querySelector<HTMLElement>('.ts-music-player');
    expect(panel).not.toBeNull();
    expect(panel?.querySelector('iframe')).not.toBeNull();
    expect(panel?.getAttribute('data-chrome-hidden')).toBe('true');

    // Navigate away to Home without pressing Play -> global player unmounts completely and fires no exposure.
    env.exposureCalls = [];
    env.pathname = '/en';
    await act(async () => { renderTree(false); });
    expect(document.querySelector('.ts-music-player')).toBeNull();
    expect(env.exposureCalls.some((c) => c.feature === 'music' && c.active)).toBe(false);
    expect(localStorage.getItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY)).toBeNull();
  });

  it('persists and pins the global bar only after explicit Play, and marks hero visibility on /music', async () => {
    await act(async () => { renderTree(true); });
    const playBtn = document.querySelector<HTMLButtonElement>('.ts-music-hero__playbtn');
    expect(playBtn).not.toBeNull();

    await act(async () => { playBtn!.click(); });

    // Persisted after explicit Play
    const stored = JSON.parse(localStorage.getItem(LOCAL_MUSIC_PREFERENCE_STORAGE_KEY) || 'null');
    expect(stored?.performanceId).toBeTruthy();

    // Still on /music with hero intersecting -> mobile-hero-visible flag hides duplicate mobile bar chrome
    const onMusicPanel = document.querySelector<HTMLElement>('.ts-music-player');
    expect(onMusicPanel?.getAttribute('data-mobile-hero-visible')).toBe('true');
    expect(onMusicPanel?.getAttribute('data-chrome-hidden')).toBe('false');

    // Navigating to Home keeps the engaged persistent bar visible
    env.exposureCalls = [];
    env.pathname = '/en';
    await act(async () => { renderTree(false); });
    const onHomePanel = document.querySelector<HTMLElement>('.ts-music-player');
    expect(onHomePanel).not.toBeNull();
    expect(onHomePanel?.getAttribute('data-chrome-hidden')).toBe('false');
    expect(onHomePanel?.getAttribute('data-mobile-hero-visible')).toBe('false');
    expect(env.exposureCalls.some((c) => c.feature === 'music' && c.active)).toBe(true);
  });

  // Failure mode (PR #1672 review round 1): a /music visit without Play marks
  // the seeded track preview-only. When another tab plays and saves its queue,
  // this tab adopts that saved playback through the storage event; keeping the
  // preview flag would hide the adopted track once the visitor leaves /music.
  it('keeps the global bar for playback another tab saved while this one previewed /music', async () => {
    await act(async () => { renderTree(true); });
    const saved = {
      playlists: [],
      activePlaylistId: null,
      currentTrack: { ...TRACK_B, addedAt: '2026-11-22T00:00:00.000Z' },
      queueContext: null,
      repeatMode: 'all',
      shuffle: false,
      dismissedUntilExplicitPlay: false,
    };
    localStorage.setItem('tsubaki:musicPlaylists:v1', JSON.stringify(saved));
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'tsubaki:musicPlaylists:v1' }));
    });
    env.pathname = '/en';
    await act(async () => { renderTree(false); });
    expect(document.querySelector('.ts-music-player')).not.toBeNull();
    expect(document.querySelector('.ts-music-player')?.textContent).toContain('Song B');
  });

  it('never applies display:none to .ts-music-player or .ts-music-player__stage in visibility CSS', () => {
    const cssPath = join(__dirname, 'music/music-player-visibility.css');
    const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // Must target non-stage children (:not(.ts-music-player__stage)), never the aside or stage itself
    expect(css).toContain(':not(.ts-music-player__stage)');
    expect(css).not.toMatch(/\.ts-music-player(?:\[[^\]]+\])+\s*\{[^}]*display\s*:\s*none/i);
    expect(css).not.toMatch(/(?<!:not\()\.ts-music-player__stage[^{]*\{[^}]*display\s*:\s*none/i);
  });

  // Failure mode (PR #1672 review round 1): the module cache of tracks without
  // maxres is filled only in the browser. Reading it during the first client
  // render made a server-rendered maxres <img> hydrate as mqdefault, a
  // mismatch React reports but does not patch, so the broken URL stayed.
  it('useStableThumb hydrates the server maxres source, then applies a known fallback', async () => {
    const MAXRES = 'https://i.ytimg.com/vi/VQvbdJB8aD8/maxresdefault.jpg';
    const MQ = 'https://i.ytimg.com/vi/VQvbdJB8aD8/mqdefault.jpg';
    function ThumbProbe() {
      const { src, ref, onLoad, onError } = useStableThumb('track-cached', 'https://i.ytimg.com/vi/VQvbdJB8aD8/hqdefault.jpg');
      // eslint-disable-next-line @next/next/no-img-element
      return <img ref={ref} src={src ?? undefined} alt="" onLoad={onLoad} onError={onError} />;
    }
    // An earlier thumbnail of this track found no maxres.
    await act(async () => { root!.render(<ThumbProbe />); });
    await act(async () => { host.querySelector('img')!.dispatchEvent(new Event('error')); });
    expect(host.querySelector('img')!.getAttribute('src')).toBe(MQ);
    await act(async () => { root!.unmount(); });
    root = null;

    // The server never sees that cache, so its HTML carries maxres.
    const server = document.createElement('div');
    server.innerHTML = `<img src="${MAXRES}" alt="">`;
    document.body.appendChild(server);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const recoverable = vi.fn();
    let hydrated: Root | null = null;
    try {
      await act(async () => {
        hydrated = hydrateRoot(server, <ThumbProbe />, { onRecoverableError: recoverable });
      });
      expect(errors).not.toHaveBeenCalled();
      expect(recoverable).not.toHaveBeenCalled();
      expect(server.querySelector('img')!.getAttribute('src')).toBe(MQ);
    } finally {
      await act(async () => { hydrated?.unmount(); });
      server.remove();
    }
  });

  it('useStableThumb falls back from maxresdefault.jpg when already errored pre-hydration', async () => {
    function ThumbProbe() {
      const { src, ref, onLoad, onError } = useStableThumb('track-404', 'https://i.ytimg.com/vi/VQvbdJB8aD8/hqdefault.jpg');
      // eslint-disable-next-line @next/next/no-img-element
      return <img ref={ref} src={src ?? undefined} alt="" onLoad={onLoad} onError={onError} />;
    }
    // Simulate an image whose maxresdefault.jpg already 404d before React attached onError
    const origComplete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    const origNaturalWidth = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 0 });
    try {
      await act(async () => { root!.render(<ThumbProbe />); });
      const img = host.querySelector('img')!;
      // Same fallback as before this hook learnt the pre-hydration check:
      // 16:9 mqdefault, never the letterboxed 4:3 hqdefault, which shows black
      // bars in the square artwork boxes.
      expect(img.getAttribute('src')).toBe('https://i.ytimg.com/vi/VQvbdJB8aD8/mqdefault.jpg');
      // mqdefault is the last tier: a further error does not swap again.
      await act(async () => { img.dispatchEvent(new Event('error')); });
      expect(img.getAttribute('src')).toBe('https://i.ytimg.com/vi/VQvbdJB8aD8/mqdefault.jpg');
    } finally {
      if (origComplete) Object.defineProperty(HTMLImageElement.prototype, 'complete', origComplete);
      if (origNaturalWidth) Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', origNaturalWidth);
    }
  });
});
