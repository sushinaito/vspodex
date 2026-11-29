'use client';

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { MusicTrackRow } from '@/lib/music/queries';
import { loadYouTubeIframeApi, type YouTubeIframePlayer } from '@/lib/youtube/iframe-api';
import { clearHost, mountHostedIframe } from '@/lib/detached-dom';
import { recordPerformanceDurationAction } from '@/lib/actions/music';
import { thumbAt } from '@/lib/img';
import { playbackBridge, type PlaybackController } from './playback-bridge';
import type { TrackPlayOptions } from './playback-bridge-core';
import { PlaybackEngine, PLAYBACK_LIMITS, type TransportSnapshot } from './playback-engine';
import { musicPlayerPort, readMusicObservation } from './youtube-transport';

interface Options {
  track: MusicTrackRow;
  resume: number;
  volume: number;
  showPlayer: boolean;
  musicRoute: boolean;
  preparePlayer: boolean;
  bgmEnabled: boolean;
  onPromote(): void;
  canRecord: boolean;
  iframeTitle: string;
  onShowVideo(): void;
  onEngage(track: MusicTrackRow, persistSelection: boolean): void;
  onTrack(track: MusicTrackRow): void;
  next(trackId: string, manual: boolean): MusicTrackRow | null;
  previous(trackId: string): MusicTrackRow | null;
  persistResume(trackId: string, seconds: number): boolean | Promise<boolean>;
  commitVolume(volume: number): void;
}
function identity(track: MusicTrackRow) {
  return { id: track.id, videoId: track.platformVideoId, duration: track.durationSeconds ?? 0 };
}
declare global {
  interface Window { __tsMusicDebug?: () => { snapshot: TransportSnapshot; events: ReturnType<PlaybackEngine['getTrace']> } }
}

/** React connects an existing player to the controller; it never owns transport decisions. */
export function useMusicTransport(options: Options) {
  const latest = useRef(options);
  const activeTrack = useRef(options.track);
  const actions = useRef<PlaybackController | null>(null);
  const ended = useRef<(snapshot: TransportSnapshot) => void>(() => {});
  const [engine] = useState(() => new PlaybackEngine(identity(options.track), options.resume, options.volume,
    () => performance.now(), (snapshot) => ended.current(snapshot)));
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const resumeAfterRoute = useRef(false);
  // Explicit dismissal is not route parking or historical engagement. Keep
  // the engine's live resume position, but require a user Play to re-engage.
  const dismissed = useRef(false);
  const engagementHandled = useRef(false);
  const previousMusicRoute = useRef(options.musicRoute);
  const lastResume = useRef<{ id: string; seconds: number; at: number } | null>(null);
  const durations = useRef(new Map<string, number>());

  function persistResume(force = false) {
    const s = engine.getSnapshot();
    if (!s.engaged) return;
    const seconds = s.phase === 'ended' || (s.duration > 0 && s.currentTime >= s.duration - 3)
      ? 0 : Math.round(s.currentTime);
    const now = Date.now();
    const last = lastResume.current;
    if (!force && last && last.id === s.trackId && Math.abs(seconds - last.seconds) < 15 && now - last.at < 30_000) return;
    lastResume.current = { id: s.trackId, seconds, at: now };
    // A failed save must never affect transport or become an unhandled rejection.
    void Promise.resolve(latest.current.persistResume(s.trackId, seconds)).catch(() => {});
  }
  function selectTrack(track: MusicTrackRow, restart = false, selection?: TrackPlayOptions) {
    if (!latest.current.showPlayer) return;
    dismissed.current = false;
    engagementHandled.current = true;
    activeTrack.current = track;
    latest.current.onEngage(track, selection?.selection !== 'persisted');
    // The caller may have just seeded a new queue in this same gesture. Its
    // React props still describe the old playlist until commit.
    if (!selection) latest.current.onTrack(track);
    engine.select(identity(track), 0, true, restart);
    engine.play();
    if (track.platform !== 'youtube') engine.unavailable(engine.getSnapshot().mount);
  }

  useLayoutEffect(() => {
    latest.current = options;
    // Keep all externally registered callbacks stable across renders. They read
    // these commit-updated handlers, not a stale render/track closure.
    actions.current = {
      play() {
        if (!latest.current.showPlayer) return;
        const restoreCursor = dismissed.current || !engine.getSnapshot().engaged;
        dismissed.current = false;
        engagementHandled.current = true;
        const track = latest.current.track;
        latest.current.onEngage(track, restoreCursor);
        // Prepared previews and dismissed cursors are not yet an explicit
        // selection. First Play adopts them into the queue and preferences.
        if (restoreCursor) latest.current.onTrack(track);
        if (track.id !== engine.getSnapshot().trackId) {
          activeTrack.current = track; engine.select(identity(track), 0, true);
        }
        engine.play();
        if (track.platform !== 'youtube') engine.unavailable(engine.getSnapshot().mount);
      },
      playTrack: (track, selection) => selectTrack(track, false, selection),
      togglePlay() {
        if (engine.getSnapshot().canPause) { engine.pause(); persistResume(true); }
        else actions.current?.play();
      },
      next() { const next = latest.current.next(engine.getSnapshot().trackId, true); if (next) selectTrack(next); },
      previous() { const prev = latest.current.previous(engine.getSnapshot().trackId); if (prev) selectTrack(prev); },
      seek(seconds) { engine.seek(seconds); persistResume(true); },
      setVolume: (volume) => engine.setVolume(volume),
      commitVolume: () => latest.current.commitVolume(engine.getSnapshot().volume),
      showVideo: () => latest.current.onShowVideo(),
    };
    ended.current = (s) => {
      persistResume(true);
      const next = latest.current.next(s.trackId, false);
      if (next) selectTrack(next, next.id === s.trackId);
    };
  });

  useLayoutEffect(() => {
    activeTrack.current = options.track;
    const current = engine.getSnapshot();
    const changed = current.trackId !== options.track.id || current.videoId !== options.track.platformVideoId;
    // A metadata fallback is not a new Play command. Only an attached, live
    // playback intent may carry across a prop-driven track change.
    const continuePlayback = !dismissed.current && current.attached && current.intent && options.showPlayer;
    if (changed && continuePlayback) latest.current.onEngage(options.track, false);
    engine.select(identity(options.track), 0, continuePlayback);
    // Restored metadata must not overwrite a position once the user engaged.
    if (!engine.getSnapshot().engaged) engine.seek(options.resume);
  }, [engine, options.track.id, options.track.platformVideoId, options.resume, options.showPlayer]);

  useEffect(() => { engine.setVolume(options.volume); }, [engine, options.volume]);

  useLayoutEffect(() => {
    const current = engine.getSnapshot();
    const leavingMusic = previousMusicRoute.current && !options.musicRoute;
    previousMusicRoute.current = options.musicRoute;
    const promote = leavingMusic && current.intent && !options.bgmEnabled;
    if (promote) latest.current.onPromote();
    const permitted = options.showPlayer && (options.musicRoute || options.bgmEnabled || promote
      || (options.preparePlayer && !current.engaged));
    if (!permitted || (!current.engaged && !options.preparePlayer)) {
      if (current.attached || current.intent) {
        resumeAfterRoute.current = !options.showPlayer && current.intent;
        persistResume(true);
        engine.detach();
      }
    } else if (resumeAfterRoute.current) {
      resumeAfterRoute.current = false;
      engine.play();
    } else if (options.preparePlayer && !dismissed.current && options.track.platform === 'youtube') {
      // An onReady callback is too late to carry Safari's user activation.
      // Cue without autoplay before the user taps the page's Play control.
      engine.prepare();
    }
    // One route policy owns promotion AND parking, before any iframe teardown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, options.showPlayer, options.musicRoute, options.preparePlayer, options.bgmEnabled]);

  useLayoutEffect(() => {
    const handlers: PlaybackController = {
      play: () => actions.current?.play(), playTrack: (track, selection) => actions.current?.playTrack(track, selection),
      togglePlay: () => actions.current?.togglePlay(), next: () => actions.current?.next(),
      previous: () => actions.current?.previous(), seek: (s) => actions.current?.seek(s),
      setVolume: (v) => actions.current?.setVolume(v), commitVolume: () => actions.current?.commitVolume(),
      showVideo: () => actions.current?.showVideo?.(),
    };
    const connection = playbackBridge.connectController(handlers, () => latest.current.canRecord);
    const publish = () => connection.publish(engine.getSnapshot());
    const unsubscribe = engine.subscribe(publish);
    publish();
    return () => { unsubscribe(); connection.disconnect(); };
  }, [engine]);

  useLayoutEffect(() => {
    if (!snapshot.attached || !options.showPlayer) return;
    const host = hostRef.current;
    if (!host) return;
    const start = engine.getSnapshot();
    const mount = start.mount;
    let cancelled = false;
    let player: YouTubeIframePlayer | null = null;
    const params = new URLSearchParams({ autoplay: '0', controls: '1', enablejsapi: '1',
      playsinline: '1', rel: '0', origin: window.location.origin });
    // autoplay=0 is essential: a paused/cancelled attempt cannot start audio
    // before onReady has checked the latest intent. Do not key on track id.
    const iframe = mountHostedIframe(host, {
      src: `https://www.youtube.com/embed/${encodeURIComponent(start.videoId)}?${params}`,
      title: latest.current.iframeTitle,
      allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
      className: 'ts-music-player__iframe',
    });
    void loadYouTubeIframeApi().then((yt) => {
      if (cancelled) return;
      player = new yt.Player(iframe, { events: {
        onReady(event) {
          if (cancelled) return;
          engine.attach(musicPlayerPort(event.target), mount);
          engine.sample();
        },
        onStateChange(event) {
          if (cancelled) return;
          const observation = readMusicObservation(event.target, event.data);
          if (observation) engine.observe(observation, mount);
        },
        onAutoplayBlocked(event) {
          if (!cancelled) engine.blocked(mount, readMusicObservation(event.target)?.videoId ?? null);
        },
        onError(event) {
          if (cancelled) return;
          const id = readMusicObservation(event.target)?.videoId;
          if (!id || id === engine.getSnapshot().videoId) engine.unavailable(mount, event.data);
        },
      } });
    }).catch(() => { if (!cancelled) engine.unavailable(mount); });
    return () => {
      cancelled = true;
      engine.releasePort(mount);
      try { player?.destroy(); } catch { /* Partial YouTube instance. */ }
      clearHost(host);
    };
  }, [engine, snapshot.attached, snapshot.mount, options.showPlayer]);

  useEffect(() => {
    const tick = () => engine.tick();
    engine.setHidden(document.visibilityState === 'hidden');
    const interval = window.setInterval(tick, PLAYBACK_LIMITS.tickMs);
    const visibility = () => {
      const hidden = document.visibilityState === 'hidden';
      // Stamp visibility BEFORE reading: Safari may have already paused the
      // iframe. Sampling first would mistake that environmental pause for the user.
      engine.setHidden(hidden);
      if (hidden) { engine.sample(); persistResume(true); }
    };
    const pagehide = () => { engine.setHidden(true); engine.sample(); persistResume(true); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('pageshow', visibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', pagehide);
      window.removeEventListener('pageshow', visibility);
    };
    // Callbacks read the engine and latest options, never render-time transport.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);

  useEffect(() => {
    // The native YouTube Play button can be the first gesture on a prepared
    // iframe. Adopt its queue/persistence ownership once, just like page Play.
    if (!snapshot.engaged || engagementHandled.current) return;
    engagementHandled.current = true;
    latest.current.onEngage(activeTrack.current, true);
    latest.current.onTrack(activeTrack.current);
  }, [snapshot.engaged]);

  useEffect(() => {
    if (snapshot.isPlaying) persistResume();
    if (!snapshot.durationConfirmed || snapshot.duration <= 0) return;
    const seconds = Math.floor(snapshot.duration);
    if (seconds <= 0 || durations.current.get(snapshot.trackId) === seconds) return;
    durations.current.delete(snapshot.trackId); durations.current.set(snapshot.trackId, seconds);
    if (durations.current.size > 500) durations.current.delete(durations.current.keys().next().value!);
    playbackBridge.recordTrackDuration(snapshot.trackId, seconds);
    void recordPerformanceDurationAction({ performanceId: snapshot.trackId, durationSeconds: seconds }).catch(() => {});
    // Playback persistence is throttled inside persistResume; no projected time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.currentTime, snapshot.isPlaying, snapshot.trackId, snapshot.duration, snapshot.durationConfirmed]);

  useEffect(() => {
    if (!snapshot.attached || !('mediaSession' in navigator)) return;
    const track = activeTrack.current;
    const artwork = thumbAt(track.thumbnailUrl, 'mq');
    let metadata: MediaMetadata | null = null;
    try {
      if (typeof MediaMetadata !== 'undefined') metadata = new MediaMetadata({ title: track.title,
        artist: track.channel.displayName, artwork: artwork ? [{ src: artwork, sizes: '320x180' }] : [] });
      navigator.mediaSession.metadata = metadata;
      const handlers: Array<[MediaSessionAction, () => void]> = [
        ['play', () => actions.current?.play()],
        ['pause', () => { engine.pause(); persistResume(true); }],
        ['previoustrack', () => actions.current?.previous()], ['nexttrack', () => actions.current?.next()],
      ];
      for (const [action, handler] of handlers) {
        try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* Optional action. */ }
      }
      return () => {
        for (const [action] of handlers) {
          try { navigator.mediaSession.setActionHandler(action, null); } catch { /* Optional action. */ }
        }
        if (navigator.mediaSession.metadata === metadata) {
          navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none';
        }
      };
    } catch { /* MediaSession is optional on embedded browsers. */ }
    // Handlers resolve through actions; metadata changes only with identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, snapshot.attached, snapshot.trackId]);
  useEffect(() => {
    if (!snapshot.attached || !('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = snapshot.isPlaying ? 'playing' : 'paused';
  }, [snapshot.attached, snapshot.isPlaying]);

  useEffect(() => {
    let enabled = false;
    try { enabled = localStorage.getItem('ts-music-debug') === '1'; } catch { /* Storage unavailable. */ }
    engine.enableTrace(enabled);
    if (!enabled) return;
    const debug = () => ({ snapshot: engine.getSnapshot(), events: engine.getTrace() });
    window.__tsMusicDebug = debug;
    return () => { if (window.__tsMusicDebug === debug) delete window.__tsMusicDebug; };
  }, [engine]);

  return { snapshot, hostRef, engine, currentTrack: activeTrack.current,
    pause: () => { engine.pause(); persistResume(true); },
    close: () => {
      dismissed.current = true;
      persistResume(true); resumeAfterRoute.current = false;
      engine.detach(); playbackBridge.cancelPendingPlay();
    },
  };
}
