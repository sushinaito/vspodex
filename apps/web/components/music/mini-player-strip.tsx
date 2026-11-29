'use client';

import { useUsageExposure } from '@/lib/usage/exposure';

import Link from 'next/link';
import { useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { GlassBackdrop } from '@/components/glass-backdrop';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type { MusicPlaylistTrack } from '@/lib/playlists/types';
import { thumbAt } from '@/lib/img';
import { EqGlyph } from './eq-glyph';
import { formatPlaybackTime } from './playback-state';
import { playbackBridge, useTrackPlaybackState } from './playback-bridge';
import { PlaybackNotice } from './playback-notice';
import { playbackCopy } from './playback-copy';

export function MiniPlayerStrip({ track }: { track: MusicPlaylistTrack }) {
  const { t, locale } = useI18n();
  useUsageExposure('music', true);
  const playlists = useMusicPlaylists();
  const playback = useTrackPlaybackState(track.id, track.durationSeconds);
  const thumb = thumbAt(track.thumbnailUrl, 'mq');
  const barRef = useRef<HTMLDivElement | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ id: string; ratio: number } | null>(null);
  const dragRatio = drag?.id === track.id ? drag.ratio : null;
  const current = dragRatio !== null ? dragRatio * playback.duration : playback.currentTime;
  const percent = playback.duration > 0 ? Math.min(100, current / playback.duration * 100) : 0;
  function ratio(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = barRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
  }
  function finish(event: ReactPointerEvent<HTMLDivElement>, cancel = false) {
    if (!cancel && dragRatio !== null && playback.seekable) playbackBridge.seek(ratio(event) * playback.duration, track.id);
    setDrag(null); setHover(null);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
  }
  return (
    <>
      <div className={`ts-music-mini ts-glass${playback.isPlaying ? ' is-playing' : ''}`} style={{ '--ts-mini-progress': `${percent}%` } as CSSProperties} role="region" aria-label={t('music.playingNow')}>
        <GlassBackdrop blur={12} strength={22} />
        <div className="ts-music-mini__art" aria-hidden>
          {thumb ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumb} alt="" loading="eager" decoding="async" referrerPolicy="no-referrer" />
          ) : <span className="ts-music-mini__art-empty">{track.channel.displayName.slice(0, 1)}</span>}
          {playback.isPlaying && <span className="ts-music-mini__art-eq"><EqGlyph bars={3} size={10} /></span>}
        </div>
        <div className="ts-music-mini__info">
          <div className="ts-music-mini__title"><Icon name="music" size={11} />
            <Link href="/music" prefetch={false} className="ts-music-mini__title-link" title={track.title}>{track.title}</Link>
            <span className="ts-music-mini__sep">·</span>
            <Link href={`/music/artist/${track.channel.slug}`} prefetch={false} className="ts-music-mini__chan">{track.channel.displayName}</Link>
          </div>
          <div className="ts-music-mini__sub">{playback.canPause && !playback.isPlaying ? playbackCopy(locale).phase[playback.phase] : playlists.activePlaylist ? t('music.miniFromPlaylist', { name: playlists.activePlaylist.name })
            : playlists.queueSourceLabel ? t('music.miniFromQueue', { name: playlists.queueSourceLabel }) : t('music.miniSingle')}</div>
        </div>
        <div className="ts-music-mini__transport">
          <button type="button" className="ts-music-mini__btn" disabled={!playlists.canGoPrevious} aria-label={t('music.previous')} title={t('music.previous')}
            onClick={() => { if (playback.isCurrent) playbackBridge.previous(); else { const next = playlists.getPreviousTrack(track.id); if (next) playbackBridge.playTrack(next); } }}><Icon name="skipBack" size={12} /></button>
          <button type="button" className="ts-music-mini__play" onClick={() => {
                // A dismissed player has no controller. Restore its cursor so
                // the queued, explicitly targeted Play can mount a new owner.
                if (!playback.isCurrent) playlists.playTrack(track, playlists.activePlaylistId);
                playbackBridge.toggleTrack(track);
              }}
            aria-label={playback.canPause ? t('music.pause') : t('music.play')} title={playback.canPause ? t('music.pause') : t('music.play')}><Icon name={playback.canPause ? 'pause' : 'play'} size={12} /></button>
          <button type="button" className="ts-music-mini__btn" disabled={!playlists.canGoNext} aria-label={t('music.next')} title={t('music.next')}
            onClick={() => { if (playback.isCurrent) playbackBridge.next(); else { const next = playlists.getNextTrack(track.id, { userInitiated: true }); if (next) playbackBridge.playTrack(next); } }}><Icon name="skipForward" size={12} /></button>
        </div>
        <div ref={barRef} className="ts-music-mini__bar" role="slider" tabIndex={playback.seekable ? 0 : -1}
          aria-label={t('music.seek')} aria-valuemin={0} aria-valuemax={Math.max(1, Math.round(playback.duration))}
          aria-valuenow={Math.round(current)} aria-disabled={!playback.seekable}
          aria-valuetext={`${formatPlaybackTime(current)} / ${formatPlaybackTime(playback.duration)}`}
          onPointerDown={(e) => { if (!playback.seekable) return; e.preventDefault(); barRef.current?.focus(); e.currentTarget.setPointerCapture(e.pointerId); setDrag({ id: track.id, ratio: ratio(e) }); }}
          onPointerMove={(e) => { if (!playback.seekable) return; const value = ratio(e); setHover(value); if (dragRatio !== null) setDrag({ id: track.id, ratio: value }); }}
          onPointerUp={(e) => finish(e)} onPointerCancel={(e) => finish(e, true)} onPointerLeave={() => { if (dragRatio === null) setHover(null); }}
          onKeyDown={(e) => {
            if (!playback.seekable) return;
            const step = e.shiftKey ? 10 : 5;
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? playback.duration
              : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? playback.currentTime - step
                : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? playback.currentTime + step : null;
            if (next !== null) { e.preventDefault(); playbackBridge.seek(next, track.id); }
          }}><i />
          {hover !== null && playback.seekable && <span className="ts-music-mini__hover-indicator" style={{ left: `${hover * 100}%` }}><span className="ts-music-mini__hover-time">{formatPlaybackTime(hover * playback.duration)}</span></span>}
        </div>
      </div>
      <PlaybackNotice track={track} />
    </>
  );
}
