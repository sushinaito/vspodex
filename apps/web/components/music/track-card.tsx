'use client';

import { useUsageExposure } from '@/lib/usage/exposure';

import { useRef } from 'react';
import { Icon } from '@/components/console/icon';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import type { MusicTrackRow } from '@/lib/music/queries';
import { EqGlyph } from './eq-glyph';
import { playbackBridge } from './playback-bridge';
import { useStableThumb } from './use-stable-thumb';

export function TrackCard({
  track,
  isSelected,
  isPlaying,
  busy,
  canSavePlaylists,
  onPlay,
  onAdd,
}: {
  track: MusicTrackRow;
  isSelected: boolean;
  isPlaying: boolean;
  busy: boolean;
  canSavePlaylists: boolean;
  onPlay: () => void;
  onAdd: (anchor: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  useUsageExposure('music', true);
  // YouTube's `hq` and `sd` variants are 4:3 with letterbox bars baked in,
  // which show as visible bands on a square card. `useStableThumb` tries
  // `maxres` first for hi-DPI crispness and remembers the ~20 % of older
  // videos that lack a maxres pass so re-mounts don't replay the
  // placeholder-fetch flicker.
  const { src: thumb, ref: thumbRef, onLoad, onError } = useStableThumb(track.id, track.thumbnailUrl);
  const avatar = avatarAt(track.channel.avatarUrl, 24);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const handlePrimary = () => {
    if (isPlaying) playbackBridge.togglePlay();
    else onPlay();
  };
  return (
    <article
      className={`ts-music-card${isSelected ? ' is-selected' : ''}${isPlaying ? ' is-playing' : ''}`}
    >
      <button
        type="button"
        className="ts-music-card__thumb"
        onClick={handlePrimary}
        aria-label={isPlaying ? t('music.pauseTrack', { title: track.title }) : t('music.playTrack', { title: track.title })}
      >
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={thumbRef}
            src={thumb}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={onLoad}
            onError={onError}
          />
        ) : (
          <span className="ts-music-card__thumb-empty" aria-hidden>
            {track.channel.displayName.slice(0, 1)}
          </span>
        )}
        {isPlaying && (
          <span className="ts-music-card__eq" aria-hidden>
            <EqGlyph bars={3} size={10} />
          </span>
        )}
        <span className="ts-music-card__center-play" aria-hidden>
          <Icon name={isPlaying ? 'pause' : 'play'} size={36} />
        </span>
      </button>
      <button
        ref={addRef}
        type="button"
        className="ts-music-card__add"
        disabled={!canSavePlaylists}
        onClick={() => onAdd(addRef.current)}
        aria-label={
          canSavePlaylists
            ? t('music.addTrackToPlaylist', { title: track.title })
            : t('music.loginToSavePlaylists')
        }
        title={canSavePlaylists ? t('music.addToPlaylistTitle') : t('music.loginToSavePlaylists')}
      >
        <Icon name="plus" size={13} />
      </button>
      <div className="ts-music-card__body">
        {track.isFavoriteChannel && (
          <div className="ts-music-card__badges">
            <span>{t('music.following')}</span>
          </div>
        )}
        <h2 title={track.title}>{track.title}</h2>
        <HoverableLink href={`/music/artist/${track.channel.slug}`} prefetch={false} className="ts-music-card__channel">
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatar} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
          ) : (
            <span className="ts-music-card__avatar" aria-hidden>
              {track.channel.displayName.slice(0, 1)}
            </span>
          )}
          <span>{track.channel.displayName}</span>
        </HoverableLink>
      </div>
      {busy && <span className="ts-music-card__busy" aria-hidden>{t('music.saveBusy')}</span>}
    </article>
  );
}
