'use client';

import { useUsageExposure } from '@/lib/usage/exposure';

import Link from 'next/link';
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type { MusicTrackRow } from '@/lib/music/queries';
import { avatarAt, thumbAt } from '@/lib/img';
import { EqGlyph } from './eq-glyph';
import { playbackBridge, useTrackPlaybackState } from './playback-bridge';
import { PlaybackNotice } from './playback-notice';
import { playbackCopy } from './playback-copy';
import { formatPlaybackTime } from './playback-state';
import { useStableThumb } from './use-stable-thumb';

interface Props {
  track: MusicTrackRow;
  canSavePlaylists?: boolean;
  /** The viewer has not picked anything yet; `track` is only an offer. */
  suggested?: boolean;
  onAddToPlaylist: (track: MusicTrackRow) => void;
}
export function NowPlayingHero({ track, canSavePlaylists = true, suggested = false, onAddToPlaylist }: Props) {
  const { t, locale } = useI18n();
  useUsageExposure('music', true);
  const playlists = useMusicPlaylists();
  const playback = useTrackPlaybackState(track.id, track.durationSeconds);
  const copy = playbackCopy(locale);
  const isSuggestion = suggested && !playback.isPlaying;
  const { src: heroSrc, ref: heroThumbRef, onLoad: onHeroLoad, onError: onHeroError } = useStableThumb(track.id, track.thumbnailUrl);
  const backdropSrc = thumbAt(track.thumbnailUrl, 'mq');
  const avatar = avatarAt(track.channel.avatarUrl, 36);
  const sourcePlaylist = playlists.activePlaylist;
  const queueSourceLabel = playlists.queueSourceLabel;
  const repeatLabel = playlists.repeatMode === 'one' ? t('music.repeatOne')
    : playlists.repeatMode === 'all' ? t('music.repeatAll') : t('music.repeatOff');
  const barRef = useRef<HTMLDivElement | null>(null);
  const volumeRef = useRef<HTMLDivElement | null>(null);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [drag, setDrag] = useState<{ trackId: string; ratio: number } | null>(null);
  const dragRatio = drag?.trackId === track.id ? drag.ratio : null;
  const displayTime = dragRatio !== null ? dragRatio * playback.duration : playback.currentTime;
  const percent = playback.duration > 0 ? Math.max(0, Math.min(100, displayTime / playback.duration * 100)) : 0;

  useEffect(() => {
    if (!volumeOpen) return;
    const outside = (event: MouseEvent) => {
      if (volumeRef.current && !volumeRef.current.contains(event.target as Node)) setVolumeOpen(false);
    };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [volumeOpen]);
  function ratio(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = barRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
  }
  function previous() {
    if (playback.isCurrent) { playbackBridge.previous(); return; }
    const next = playlists.getPreviousTrack(track.id);
    if (next) playbackBridge.playTrack(next);
  }
  function next() {
    if (playback.isCurrent) { playbackBridge.next(); return; }
    const next = playlists.getNextTrack(track.id, { userInitiated: true });
    if (next) playbackBridge.playTrack(next);
  }
  function finishSeek(event: ReactPointerEvent<HTMLDivElement>, cancel = false) {
    if (!cancel && dragRatio !== null && playback.seekable) playbackBridge.seek(ratio(event) * playback.duration, track.id);
    setDrag(null);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
  }

  return (
    <section className={`ts-music-hero${playback.isPlaying ? ' is-playing' : ''}`} aria-label={t(isSuggestion ? 'music.suggestedAria' : 'music.nowPlayingAria', { title: track.title })}>
      {backdropSrc && <div className="ts-music-hero__backdrop" style={{ backgroundImage: `url("${backdropSrc}")` }} aria-hidden />}
      <div className="ts-music-hero__inner">
        <div className="ts-music-hero__art">
          {heroSrc ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img ref={heroThumbRef} src={heroSrc} alt="" loading="eager" decoding="async" fetchPriority="high" referrerPolicy="no-referrer" onLoad={onHeroLoad} onError={onHeroError} />
          ) : <span className="ts-music-hero__art-empty" aria-hidden>{track.channel.displayName.slice(0, 1)}</span>}
          {playback.isPlaying && <span className="ts-music-hero__art-eq"><EqGlyph bars={4} size={14} /></span>}
        </div>
        <div className="ts-music-hero__meta">
          <div className="ts-music-hero__kicker"><Icon name={sourcePlaylist ? 'list' : 'music'} size={11} />
            <span>{isSuggestion ? t('music.suggestedKicker')
              : sourcePlaylist ? t('music.fromPlaylist', { name: sourcePlaylist.name })
              : queueSourceLabel !== null ? t('music.fromQueue', { name: queueSourceLabel }) : t('music.singlePlayback')}</span>
          </div>
          {/* h2: the page shell owns the route's single h1. */}
          <h2 className="ts-music-hero__title">{track.title}</h2>
          <Link href={`/music/artist/${track.channel.slug}`} prefetch={false} className="ts-music-hero__channel">
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={avatar} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
            ) : <span className="ts-music-hero__avatar" aria-hidden>{track.channel.displayName.slice(0, 1)}</span>}
            <b>{track.channel.displayName}</b>
          </Link>
          {track.isFavoriteChannel && <div className="ts-music-hero__chips"><span className="ts-music-hero__chip is-accent">{t('music.followingActive')}</span></div>}
          <div role="status" aria-live="polite">{playback.canPause && !playback.isPlaying ? copy.phase[playback.phase] : null}</div>
          <PlaybackNotice track={track} />
        </div>
        <div className="ts-music-hero__controls">
          <div className="ts-music-hero__transport">
            <button type="button" className="ts-music-hero__iconbtn" disabled={!canSavePlaylists} onClick={() => onAddToPlaylist(track)}
              aria-label={canSavePlaylists ? t('music.addToPlaylist') : t('music.loginToSavePlaylists')} title={canSavePlaylists ? t('music.addToPlaylist') : t('music.loginToSavePlaylists')}><Icon name="plus" size={14} /><span className="ts-music-hero__save-label">{t('music.addToPlaylist')}</span></button>
            <button type="button" className={`ts-music-hero__iconbtn${playlists.shuffle ? ' is-on' : ''}`} onClick={playlists.toggleShuffle}
              disabled={!playlists.canShuffle} aria-pressed={playlists.shuffle} aria-label={t('music.shuffle')} title={t('music.shuffle')}><Icon name="shuffle" size={14} /></button>
            <button type="button" className="ts-music-hero__iconbtn" onClick={previous} disabled={!playlists.canGoPrevious} aria-label={t('music.previous')} title={t('music.previous')}><Icon name="skipBack" size={16} /></button>
            <button type="button" className="ts-music-hero__playbtn" onClick={() => {
                // A dismissed player has no controller. Restore its cursor so
                // the queued, explicitly targeted Play can mount a new owner.
                if (!playback.isCurrent) playlists.playTrack(track, playlists.activePlaylistId);
                playbackBridge.toggleTrack(track);
              }}
              aria-label={playback.canPause ? t('music.pause') : t('music.play')} title={playback.canPause ? t('music.pause') : t('music.play')}><Icon name={playback.canPause ? 'pause' : 'play'} size={20} /></button>
            <button type="button" className="ts-music-hero__iconbtn" onClick={next} disabled={!playlists.canGoNext} aria-label={t('music.next')} title={t('music.next')}><Icon name="skipForward" size={16} /></button>
            <button type="button" className={`ts-music-hero__iconbtn${playlists.repeatMode !== 'off' ? ' is-on' : ''}`} onClick={playlists.cycleRepeat}
              disabled={!playlists.canRepeat} aria-label={t('music.repeat', { mode: repeatLabel })} title={t('music.repeat', { mode: repeatLabel })}><Icon name="repeat" size={14} />{playlists.repeatMode === 'one' && <span className="ts-music-hero__repeat-one">1</span>}</button>
            <div ref={volumeRef} className={`ts-music-hero__volume${volumeOpen ? ' is-open' : ''}`}>
              <button type="button" className="ts-music-hero__iconbtn" onClick={() => setVolumeOpen((open) => !open)} aria-label={t('music.volume')} aria-expanded={volumeOpen} title={t('music.volume')}><Icon name="volume" size={14} /></button>
              <div className="ts-music-hero__volume-panel"><input type="range" min={0} max={100} step={1} value={playback.volume} aria-label={t('music.volume')}
                onChange={(event) => playbackBridge.setVolume(Number(event.target.value))} onPointerUp={() => playbackBridge.commitVolume()}
                onKeyUp={() => playbackBridge.commitVolume()} onBlur={() => playbackBridge.commitVolume()} /></div>
            </div>
          </div>
          <div className="ts-music-hero__progress" style={{ '--ts-hero-progress': `${percent}%` } as CSSProperties}>
            <span className="mono">{formatPlaybackTime(displayTime)}</span>
            <div ref={barRef} className={`ts-music-hero__bar${playback.seekable ? ' is-seekable' : ''}${dragRatio !== null ? ' is-dragging' : ''}`}
              role="slider" tabIndex={playback.seekable ? 0 : -1} aria-label={t('music.playbackProgress')} aria-valuemin={0}
              aria-valuemax={Math.max(1, Math.round(playback.duration))} aria-valuenow={Math.round(displayTime)} aria-disabled={!playback.seekable}
              onPointerDown={(e) => { if (!playback.seekable) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setDrag({ trackId: track.id, ratio: ratio(e) }); }}
              onPointerMove={(e) => { if (dragRatio !== null) setDrag({ trackId: track.id, ratio: ratio(e) }); }}
              onPointerUp={(e) => finishSeek(e)} onPointerCancel={(e) => finishSeek(e, true)}
              onKeyDown={(e) => {
                if (!playback.seekable) return;
                const step = e.shiftKey ? 10 : 5;
                const target = e.key === 'Home' ? 0 : e.key === 'End' ? playback.duration
                  : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? playback.currentTime - step
                    : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? playback.currentTime + step : null;
                if (target !== null) { e.preventDefault(); playbackBridge.seek(target, track.id); }
              }}><i /><span className="ts-music-hero__bar-knob" aria-hidden /></div>
            <span className="mono">{formatPlaybackTime(playback.duration)}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
