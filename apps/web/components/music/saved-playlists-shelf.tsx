'use client';

import { useUsageExposure } from '@/lib/usage/exposure';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { thumbAt } from '@/lib/img';
import type { MusicPlaylist } from '@/lib/playlists/types';
import { EqGlyph } from './eq-glyph';
import { playbackBridge } from './playback-bridge';
import { formatDuration } from './utils';

interface Props {
  playlists: MusicPlaylist[];
  activePlaylistId: string | null;
  /** Id of the track currently being rendered by the player, used to highlight
   *  the playlist a track belongs to even when it's not the active one. */
  playingTrackId: string | null;
  /** Whether playback is actively running — drives the EQ animation. */
  isPlaying: boolean;
  onPlay: (playlistId: string) => void;
}

/**
 * Horizontal shelf on /music that lets a signed-in user start a saved playlist
 * without bouncing through /playlist. Mirrors the look of the channel shelves
 * below (same `.ts-music-shelf` chrome) but renders playlist cards instead of
 * track cards. Empty playlists are filtered out — there's nothing to play.
 */
export function SavedPlaylistsShelf({
  playlists,
  activePlaylistId,
  playingTrackId,
  isPlaying,
  onPlay,
}: Props) {
  const { t } = useI18n();
  const railRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState<{ atStart: boolean; atEnd: boolean }>({ atStart: true, atEnd: false });

  const nonEmpty = playlists.filter((playlist) => playlist.items.length > 0);

  const updateEdges = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const atStart = el.scrollLeft <= 1;
    const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
    setEdges((prev) => (prev.atStart === atStart && prev.atEnd === atEnd ? prev : { atStart, atEnd }));
  }, []);

  useEffect(() => {
    updateEdges();
    const el = railRef.current;
    if (!el) return;
    el.addEventListener('scroll', updateEdges, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateEdges) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', updateEdges);
      ro?.disconnect();
    };
  }, [updateEdges, nonEmpty.length]);

  const scrollByPage = (direction: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    el.scrollBy({ left: direction * el.clientWidth, behavior: 'smooth' });
  };

  if (nonEmpty.length === 0) return null;

  return (
    <section
      className="ts-music-shelf ts-music-shelf--playlists"
      aria-label={t('music.yourPlaylistsAria')}
    >
      <header className="ts-music-shelf__head">
        <span className="ts-music-shelf__avatar" aria-hidden>
          <Icon name="list" size={18} />
        </span>
        <div>
          <span className="ts-music-shelf__name">{t('music.yourPlaylists')}</span>
          <div className="ts-music-shelf__sub">
            {t('music.yourPlaylistsCount', { count: nonEmpty.length })}
          </div>
        </div>
        <div className="ts-music-shelf__actions">
          <Link href="/playlist" prefetch={false} className="ts-btn ts-btn--ghost ts-music-shelf__more">
            <Icon name="sliders" size={11} /> {t('music.managePlaylists')}
          </Link>
          <button
            type="button"
            className="ts-music-shelf__nav"
            onClick={() => scrollByPage(-1)}
            disabled={edges.atStart}
            aria-label={t('music.savedPlaylistsPrev')}
          >
            <Icon name="chevL" size={14} />
          </button>
          <button
            type="button"
            className="ts-music-shelf__nav"
            onClick={() => scrollByPage(1)}
            disabled={edges.atEnd}
            aria-label={t('music.savedPlaylistsNext')}
          >
            <Icon name="chevR" size={14} />
          </button>
        </div>
      </header>
      <div className="ts-music-shelf__rail" ref={railRef}>
        {nonEmpty.map((playlist) => {
          const isPlayingFrom = playingTrackId != null
            && playlist.items.some((item) => item.id === playingTrackId);
          return (
            <div className="ts-music-shelf__rail-item" key={playlist.id}>
              <PlaylistCard
                playlist={playlist}
                isActive={playlist.id === activePlaylistId}
                isPlayingFrom={isPlayingFrom}
                isPlaying={isPlayingFrom && isPlaying}
                onPlay={() => onPlay(playlist.id)}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PlaylistCard({
  playlist,
  isActive,
  isPlayingFrom,
  isPlaying,
  onPlay,
}: {
  playlist: MusicPlaylist;
  isActive: boolean;
  isPlayingFrom: boolean;
  isPlaying: boolean;
  onPlay: () => void;
}) {
  const { t } = useI18n();
  useUsageExposure('music', playlist.items.length > 0);
  const collageTracks = playlist.items.slice(0, 4);
  const totalDur = playlist.items.reduce(
    (acc, item) => acc + (playbackBridge.getKnownDuration(item.id) ?? item.durationSeconds ?? 0),
    0,
  );
  const countLabel = totalDur > 0
    ? t('music.playlistCountDuration', { count: playlist.items.length, duration: formatDuration(totalDur) })
    : t('music.playlistCountOnly', { count: playlist.items.length });
  const handlePrimary = () => {
    if (isPlaying) {
      playbackBridge.togglePlay();
      return;
    }
    onPlay();
  };
  return (
    <article
      className={`ts-music-pl-card${isActive ? ' is-active' : ''}${isPlayingFrom ? ' is-playing-from' : ''}${isPlaying ? ' is-playing' : ''}`}
    >
      <button
        type="button"
        className="ts-music-pl-card__thumb"
        onClick={handlePrimary}
        aria-label={
          isPlaying
            ? t('music.pause')
            : t('music.playPlaylistAria', { name: playlist.name })
        }
      >
        <span className="ts-music-pl-card__collage" aria-hidden>
          {collageTracks.length === 0 ? (
            <span className="ts-music-pl-card__collage-empty">
              <Icon name="music" size={28} />
            </span>
          ) : (
            collageTracks.map((track) => {
              const thumb = thumbAt(track.thumbnailUrl, 'mq');
              return thumb ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={track.id}
                  src={thumb}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span key={track.id} className="ts-music-pl-card__collage-tile">
                  {track.channel.displayName.slice(0, 1)}
                </span>
              );
            })
          )}
        </span>
        {isPlayingFrom && (
          <span className="ts-music-pl-card__eq" aria-hidden>
            <EqGlyph bars={3} size={10} playing={isPlaying} />
          </span>
        )}
        <span className="ts-music-pl-card__center-play" aria-hidden>
          <Icon name={isPlaying ? 'pause' : 'play'} size={36} />
        </span>
      </button>
      <div className="ts-music-pl-card__body">
        <h2 title={playlist.name}>{playlist.name}</h2>
        <div className="ts-music-pl-card__meta">{countLabel}</div>
      </div>
    </article>
  );
}
