'use client';

import { useUsageExposure } from '@/lib/usage/exposure';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { getLocalMusicTrackAction, setMusicPreferenceAction, setMusicResumeStateAction } from '@/lib/actions/music';
import type { MusicPreferenceRow, MusicTrackRow } from '@/lib/music/queries';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import { playbackBridge } from '@/components/music/playback-bridge';
import { playbackCopy } from '@/components/music/playback-copy';
import { PlaybackNotice } from '@/components/music/playback-notice';
import { useMusicTransport } from '@/components/music/use-music-transport';
import { QueueRail } from '@/components/music/queue-rail';
import { useStableThumb } from '@/components/music/use-stable-thumb';
import { useFocusTrap } from '@/components/use-focus-trap';
import { isMusicPlaybackRoute, isMusicControlRoute } from '@/components/music/routes';
import { formatPlaybackTime } from '@/components/music/playback-state';
import { LOCAL_MUSIC_PREFERENCE_EVENT, LOCAL_MUSIC_PREFERENCE_STORAGE_KEY, readLocalMusicPreference,
  writeLocalMusicPreference, type LocalMusicPreference } from '@/lib/music/local-pref';
import { SIDEBAR_PLAYER_PREF_EVENT, SIDEBAR_PLAYER_PREF_STORAGE_KEY, readSidebarPlayerAutoPopup } from '@/lib/music/sidebar-player-pref';
import { FIRST_PARTY_PLAYER_HOST_PROPS } from '@/lib/detached-dom';
import { thumbAt } from '@/lib/img';
import { toPublicPathname } from '@/lib/public-path';
import { isConsoleRoute } from './console/routes';
import { Icon } from './console/icon';
import './music/music-player-visibility.css';

/** One component identity survives anonymous -> saved-preference resolution. */
export function MusicPlayer({ preference }: { preference: MusicPreferenceRow | null }) {
  const queue = useMusicPlaylists();
  const pathname = usePathname();
  const [local, setLocal] = useState<LocalMusicPreference>(() => readLocalMusicPreference());
  const [lookedUp, setLookedUp] = useState<MusicTrackRow | null>(null);
  useEffect(() => {
    const read = () => setLocal(readLocalMusicPreference());
    const storage = (event: StorageEvent) => { if (event.key === LOCAL_MUSIC_PREFERENCE_STORAGE_KEY) read(); };
    window.addEventListener(LOCAL_MUSIC_PREFERENCE_EVENT, read);
    window.addEventListener('storage', storage);
    return () => { window.removeEventListener(LOCAL_MUSIC_PREFERENCE_EVENT, read); window.removeEventListener('storage', storage); };
  }, []);
  useEffect(() => {
    if (queue.currentTrack || preference?.track || !local.performanceId) return;
    let cancelled = false;
    void getLocalMusicTrackAction(local.performanceId).then((track) => { if (!cancelled) setLookedUp(track); }).catch(() => {});
    return () => { cancelled = true; };
  }, [local.performanceId, preference?.track, queue.currentTrack]);
  // Never auto-persist `queue.currentTrack` to localStorage merely from visiting
  // `/music` (`seedQueueIfOrphan` preview). Persistence happens strictly on
  // explicit playback engagement (`onEngage` / `save` / `pickTrack` / `onPromote`).
  const explicitTrack =
    (!queue.isPreviewOnly ? queue.currentTrack : null)
    ?? preference?.track
    ?? (lookedUp?.id === local.performanceId ? lookedUp : null);
  const previewTrack = isMusicControlRoute(pathname)
    ? (queue.currentTrack ?? queue.activePlaylist?.items[0] ?? null)
    : null;
  const track = explicitTrack ?? previewTrack;
  const isPreview = !explicitTrack;
  if (!track) return null;
  const saved = preference ?? local;
  const resume = saved.performanceId === track.id ? saved.resumePositionSeconds : 0;
  return <MusicPlayerPanel track={track} isPreview={isPreview} initialAutoplay={saved.autoplayEnabled} initialVolume={saved.volume}
    initialResume={resume} signedIn={preference !== null}
    persistedTrackId={preference ? preference.performanceId : local.performanceId}
    persistPreference={async (id, autoplay, volume) => {
      writeLocalMusicPreference({ performanceId: id, autoplayEnabled: autoplay, volume });
      if (!preference) return true;
      try { return (await setMusicPreferenceAction({ performanceId: id, autoplayEnabled: autoplay, volume })).ok; }
      catch { return false; }
    }}
    persistResume={async (id, seconds) => {
      const stored = readLocalMusicPreference();
      if (stored.performanceId === id) writeLocalMusicPreference({ ...stored, resumePositionSeconds: seconds });
      if (!preference) return true;
      try { return (await setMusicResumeStateAction({ performanceId: id, positionSeconds: seconds })).ok; }
      catch { return false; }
    }} />;
}
export function LocalMusicPlayer() { return <MusicPlayer preference={null} />; }

interface PanelProps {
  track: MusicTrackRow;
  isPreview: boolean;
  initialAutoplay: boolean;
  initialVolume: number;
  initialResume: number;
  signedIn: boolean;
  persistedTrackId: string | null;
  persistPreference(id: string | null, autoplay: boolean, volume: number): Promise<boolean>;
  persistResume(id: string, seconds: number): Promise<boolean>;
}

function MusicPlayerPanel(props: PanelProps) {
  const { t, locale } = useI18n();
  const queue = useMusicPlaylists();
  const pathname = usePathname();
  const isMusicRoute = isMusicPlaybackRoute(pathname);
  const isMusicPickerPage = toPublicPathname(pathname) === '/music';
  const [autoplay, setAutoplay] = useState(props.initialAutoplay);
  const [autoPopup, setAutoPopup] = useState(true);
  const [closed, setClosed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [videoOpen, setVideoOpen] = useState(false);
  const [heroVisible, setHeroVisible] = useState(isMusicPickerPage);
  const videoId = useId();
  const [failedThumb, setFailedThumb] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; ratio: number } | null>(null);
  const showPlayer = isConsoleRoute(pathname) && (autoPopup || isMusicRoute);
  const collapseRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useFocusTrap<HTMLElement>(expanded && !closed && showPlayer, { initialFocus: collapseRef });
  const barRef = useRef<HTMLDivElement | null>(null);
  const savedVolume = useRef(props.initialVolume);
  const volumeWrite = useRef(0);

  const transport = useMusicTransport({
    track: props.track, resume: props.initialResume, volume: props.initialVolume,
    showPlayer, musicRoute: isMusicRoute, preparePlayer: isMusicControlRoute(pathname),
    bgmEnabled: autoplay, canRecord: props.signedIn,
    onPromote() {
      setAutoplay(true);
      void props.persistPreference(transport.engine.getSnapshot().trackId, true, transport.engine.getSnapshot().volume);
    },
    iframeTitle: t('music.iframeTitle', { title: props.track.title }),
    onShowVideo() {
      if (closed || !showPlayer) return;
      setExpanded(true); setQueueOpen(false); setVideoOpen(true);
    },
    onEngage(track, persistSelection) {
      setClosed(false);
      const nextAutoplay = autoplay || !isMusicRoute;
      const promote = nextAutoplay !== autoplay;
      if (promote) setAutoplay(nextAutoplay);
      const changedTrack = !transport.engine.getSnapshot().engaged
        || track.id !== transport.engine.getSnapshot().trackId
        || track.id !== props.persistedTrackId
        || readLocalMusicPreference().performanceId !== track.id;
      // Promotion and selection are one user action. Saving each separately
      // raced the previous track against the new track and its stale BGM flag.
      if (promote || (persistSelection && changedTrack)) {
        void props.persistPreference(track.id, nextAutoplay, transport.engine.getSnapshot().volume);
      }
    },
    onTrack(track) {
      queue.playTrack(track, queue.activePlaylistId);
    },
    next: (id, manual) => queue.getNextTrack(id, { userInitiated: manual }),
    previous: (id) => queue.getPreviousTrack(id),
    persistResume: props.persistResume,
    commitVolume(value) {
      if (value === savedVolume.current) return;
      const previous = savedVolume.current;
      savedVolume.current = value;
      const seq = ++volumeWrite.current;
      void props.persistPreference(transport.engine.getSnapshot().trackId, autoplay, value).then((ok) => {
        if (!ok && volumeWrite.current === seq) {
          savedVolume.current = previous;
          transport.engine.setVolume(previous);
        }
      });
    },
  });
  const { snapshot, engine } = transport;
  const chromeHidden = props.isPreview && !snapshot.engaged && !expanded;
  const mobileHeroVisible = isMusicPickerPage && heroVisible && !expanded;
  // Report music player exposure only when visible bar chrome is actually
  // engaged (or restored explicitly), never for hidden unplayed /music previews.
  useUsageExposure('music', showPlayer && !closed && !chromeHidden && (snapshot.engaged || !props.isPreview));
  const dragRatio = drag?.id === snapshot.trackId ? drag.ratio : null;
  const track = transport.currentTrack;
  const copy = playbackCopy(locale);

  useEffect(() => {
    if (!isMusicPickerPage) return;
    const hero = document.querySelector('.ts-music-hero');
    if (!hero) return;
    if (typeof IntersectionObserver === 'undefined') {
      let cancelled = false;
      queueMicrotask(() => { if (!cancelled) setHeroVisible(true); });
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setHeroVisible(entry.isIntersecting);
      },
      { threshold: 0.05 },
    );
    observer.observe(hero);
    return () => observer.disconnect();
  }, [isMusicPickerPage]);

  useEffect(() => { setAutoplay(props.initialAutoplay); }, [props.initialAutoplay]);
  useEffect(() => {
    savedVolume.current = props.initialVolume;
  }, [props.initialVolume]);
  useEffect(() => {
    const read = () => setAutoPopup(readSidebarPlayerAutoPopup());
    const storage = (event: StorageEvent) => { if (event.key === SIDEBAR_PLAYER_PREF_STORAGE_KEY) read(); };
    read();
    window.addEventListener(SIDEBAR_PLAYER_PREF_EVENT, read);
    window.addEventListener('storage', storage);
    return () => { window.removeEventListener(SIDEBAR_PLAYER_PREF_EVENT, read); window.removeEventListener('storage', storage); };
  }, []);
  useEffect(() => {
    if (!expanded || closed || !showPlayer) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = overflow; };
  }, [expanded, closed, showPlayer]);
  useEffect(() => {
    const clear = () => {
      document.body.style.removeProperty('--ts-rail-player-h');
      document.body.style.removeProperty('--ts-music-player-h');
    };
    const panel = panelRef.current;
    if (!panel || !showPlayer || closed || chromeHidden) { clear(); return clear; }
    const publish = () => {
      // The expanded view overlays the page instead of changing its height.
      if (!expanded) document.body.style.setProperty('--ts-music-player-h', `${Math.ceil(panel.getBoundingClientRect().height)}px`);
      document.body.style.removeProperty('--ts-rail-player-h');
    };
    const observer = new ResizeObserver(publish); observer.observe(panel); publish();
    return () => { observer.disconnect(); clear(); };
  }, [expanded, showPlayer, closed, chromeHidden, panelRef]);

  function close() {
    transport.close(); setClosed(true); setExpanded(false); setVideoOpen(false); setQueueOpen(false); queue.clearCurrentTrack();
    void props.persistPreference(null, autoplay, snapshot.volume);
  }
  function collapse() { setExpanded(false); setVideoOpen(false); setQueueOpen(false); }
  function openQueue() { setExpanded(true); setQueueOpen((open) => !open); setVideoOpen(false); }
  function ratio(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = barRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
  }
  const thumb = thumbAt(track.thumbnailUrl, 'mq');
  const percent = dragRatio !== null ? dragRatio * 100 : snapshot.duration > 0 ? Math.min(100, snapshot.currentTime / snapshot.duration * 100) : 0;
  const repeat = queue.repeatMode === 'one' ? t('music.repeatOne') : queue.repeatMode === 'all' ? t('music.repeatAll') : t('music.repeatOff');
  const status = copy.phase[snapshot.phase];

  // All hooks are above this gate. The body portal never changes container.
  if (!showPlayer || closed || typeof document === 'undefined') return null;
  return createPortal(
    <>
    {expanded && <div className="ts-music-player__backdrop" onClick={collapse} />}
    <aside ref={panelRef} className="ts-music-player"
      role={expanded ? 'dialog' : undefined} aria-modal={expanded || undefined}
      aria-label={t('music.playerAria')} data-player-state={snapshot.phase} data-track-id={snapshot.trackId} data-player-open={snapshot.engaged || snapshot.attached} data-video-open={videoOpen}
      data-expanded={expanded} data-queue-open={queueOpen}
      data-chrome-hidden={chromeHidden ? 'true' : 'false'}
      data-mobile-hero-visible={mobileHeroVisible ? 'true' : 'false'}
      onKeyDown={(event) => { if (expanded && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); collapse(); } }}>
      <div className="ts-music-player__sheet-head" hidden={!expanded}>
        <button ref={collapseRef} type="button" className="ts-music-player__icon" aria-label={t('music.collapsePlayer')} onClick={collapse}><Icon name="chevD" size={20} /></button>
        <div><span>{t(queueOpen ? 'music.queueLabel' : 'music.nowPlayingLabel')}</span><strong>{queue.queueSourceLabel ?? t('music.singlePlayback')}</strong></div>
        <button type="button" className="ts-music-player__icon" onClick={close} aria-label={t('music.closePlayer')}><Icon name="x" size={16} /></button>
      </div>
      <div className="ts-music-player__artwork" hidden={!expanded || videoOpen || queueOpen}>
        {expanded && !videoOpen && !queueOpen && <PlayerArtwork track={track} />}
      </div>
      <div className="ts-music-player__head">
        <button type="button" className="ts-music-player__identity" aria-label={t('music.expandPlayer')} title={`${track.title} — ${track.channel.displayName}`} aria-expanded={expanded} onClick={() => setExpanded(true)}>
          <span className="ts-music-player__cover" aria-hidden="true">
            {thumb && failedThumb !== thumb
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={thumb} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedThumb(thumb)} />
              : <Icon name="music" size={18} />}
          </span>
          <span className="ts-music-player__meta"><strong className="ts-music-player__title">{track.title}</strong><span className="ts-music-player__channel">{track.channel.displayName}</span></span>
        </button>
        <div className="ts-music-player__actions">
          <button type="button" className="ts-music-player__icon" onClick={openQueue} aria-label={t('music.queueLabel')} aria-pressed={queueOpen}><Icon name="list" size={16} /></button>
          <button type="button" className="ts-music-player__icon" onClick={() => setExpanded(true)} aria-label={t('music.expandPlayer')} title={t('music.expandPlayer')} aria-expanded={expanded}><Icon name="chevU" size={16} /></button>
          <button type="button" className="ts-music-player__icon" onClick={close} aria-label={t('music.closePlayer')} title={t('music.closePlayer')}><Icon name="x" size={11} /></button>
        </div>
      </div>
      <div id={videoId} className="ts-music-player__stage" aria-hidden={!videoOpen} inert={!videoOpen}>
        {snapshot.attached ? <div className="ts-music-player__embed">
          {thumb && failedThumb !== thumb
            // eslint-disable-next-line @next/next/no-img-element
            ? <img className="ts-music-player__art" src={thumb} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedThumb(thumb)} />
            : <span className="ts-music-player__art-empty" aria-hidden>{track.channel.displayName.slice(0, 1)}</span>}
          <div ref={transport.hostRef} className="ts-music-player__iframe-host" {...FIRST_PARTY_PLAYER_HOST_PROPS} />
        </div> : <button type="button" className="ts-music-player__poster" onClick={() => playbackBridge.playTrack(track)} aria-label={t('music.playTrack', { title: track.title })}>
          {thumb && failedThumb !== thumb
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={thumb} alt="" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedThumb(thumb)} />
            : <span className="ts-music-player__poster-empty" aria-hidden>{track.channel.displayName.slice(0, 1)}</span>}
        </button>}
      </div>
      <div className={`ts-music-player__transport${snapshot.isPlaying ? ' is-playing' : ''}`} style={{ '--ts-music-progress': `${percent}%` } as CSSProperties}>
        <button type="button" className="ts-music-player__queue-btn" onClick={() => playbackBridge.previous()} disabled={!queue.canGoPrevious} aria-label={t('music.previous')}><Icon name="skipBack" size={12} /></button>
        <button type="button" className="ts-music-player__transport-button" onClick={() => playbackBridge.togglePlay()}
          aria-label={snapshot.canPause ? t('music.pauseBgm') : t('music.playBgm')}><Icon name={snapshot.canPause ? 'pause' : 'play'} size={11} /></button>
        <div className="ts-music-player__transport-main" aria-label={t('music.playbackStatus', { status })}>
          <div className="ts-music-player__transport-top">
            <span className="ts-music-player__status"><span className="ts-music-player__status-dot" aria-hidden />{status}</span>
            <span className="ts-music-player__time"><span className="ts-music-player__elapsed">{formatPlaybackTime(snapshot.currentTime)}</span><span className="ts-music-player__time-divider"> / </span><span className="ts-music-player__duration">{formatPlaybackTime(snapshot.duration)}</span></span>
          </div>
          <div ref={barRef} className={`ts-music-player__bar${snapshot.duration > 0 ? ' is-seekable' : ''}${percent > 0 ? ' has-progress' : ''}${dragRatio !== null ? ' is-dragging' : ''}`}
            role="slider" tabIndex={snapshot.duration > 0 ? 0 : -1} aria-label={t('music.playbackProgress')} aria-valuemin={0}
            aria-valuemax={Math.max(1, Math.round(snapshot.duration))} aria-valuenow={Math.round(dragRatio !== null ? dragRatio * snapshot.duration : snapshot.currentTime)}
            aria-disabled={snapshot.duration <= 0}
            onPointerDown={(e) => { if (snapshot.duration <= 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setDrag({ id: snapshot.trackId, ratio: ratio(e) }); }}
            onPointerMove={(e) => { if (dragRatio !== null) setDrag({ id: snapshot.trackId, ratio: ratio(e) }); }}
            onPointerUp={(e) => { if (dragRatio === null) return; playbackBridge.seek(ratio(e) * snapshot.duration, snapshot.trackId); setDrag(null); try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {} }}
            onPointerCancel={() => setDrag(null)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 10 : 5;
              const next = e.key === 'Home' ? 0 : e.key === 'End' ? snapshot.duration
                : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? snapshot.currentTime - step
                  : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? snapshot.currentTime + step : null;
              if (next !== null) { e.preventDefault(); playbackBridge.seek(next, snapshot.trackId); }
            }}><span className="ts-music-player__bar-fill" /><span className="ts-music-player__bar-knob" aria-hidden /></div>
        </div>
        <button type="button" className="ts-music-player__queue-btn" onClick={() => playbackBridge.next()} disabled={!queue.canGoNext} aria-label={t('music.next')}><Icon name="skipForward" size={12} /></button>
      </div>
      <PlaybackNotice track={track} />
      <div className="ts-music-player__utilities">
      <div className="ts-music-player__queue-controls">
        <button type="button" className={`ts-music-player__queue-btn${queue.shuffle ? ' is-on' : ''}`} onClick={queue.toggleShuffle} disabled={!queue.canShuffle} aria-pressed={queue.shuffle} aria-label={t('music.shuffle')}><Icon name="shuffle" size={12} /></button>
        <button type="button" className={`ts-music-player__queue-btn${queue.repeatMode !== 'off' ? ' is-on' : ''}`} onClick={queue.cycleRepeat} disabled={!queue.canRepeat} aria-label={t('music.repeat', { mode: repeat })}><Icon name="repeat" size={12} /><span>{queue.repeatMode === 'one' ? '1' : ''}</span></button>
        <button type="button" className="ts-music-player__queue-btn" onClick={openQueue} aria-label={t('music.queueLabel')} aria-pressed={queueOpen}><Icon name="list" size={16} /></button>
        <button type="button" className="ts-music-player__video-toggle" onClick={() => { setExpanded(true); setQueueOpen(false); setVideoOpen((open) => !open); }} aria-expanded={videoOpen} aria-controls={videoId}><Icon name="youtube" size={15} />{t(videoOpen ? 'music.hideVideo' : 'music.showVideo')}</button>
      </div>
      <label className="ts-music-player__volume"><Icon name="volume" size={11} />
        <input type="range" min={0} max={100} step={1} value={snapshot.volume} aria-label={t('music.volume')}
          onChange={(e) => engine.setVolume(Number(e.target.value))} onPointerUp={() => playbackBridge.commitVolume()}
          onKeyUp={() => playbackBridge.commitVolume()} onBlur={() => playbackBridge.commitVolume()} /><span>{snapshot.volume}</span>
      </label>
      </div>
      {expanded && queueOpen && <div className="ts-music-player__queue"><QueueRail currentTrack={track} fallbackTracks={queue.queueItems} /></div>}
      {expanded && !queueOpen && <Link className="ts-music-player__artist-link" prefetch={false} href={`/music/artist/${track.channel.slug}`} onClick={collapse}>{track.channel.displayName}<Icon name="chevR" size={14} /></Link>}
    </aside>
    </>, document.body,
  );
}

function PlayerArtwork({ track }: { track: MusicTrackRow }) {
  // Only request expanded artwork when opened; use the existing bounded
  // max-resolution fallback and browser cache instead of another data fetch.
  const { src, ref, onLoad, onError } = useStableThumb(track.id, track.thumbnailUrl);
  return src
    // eslint-disable-next-line @next/next/no-img-element
    ? <img ref={ref} src={src} alt="" decoding="async" referrerPolicy="no-referrer" onLoad={onLoad} onError={onError} />
    : <Icon name="music" size={64} />;
}
