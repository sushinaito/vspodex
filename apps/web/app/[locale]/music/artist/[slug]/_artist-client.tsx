'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import { AddToPlaylistPopover } from '@/components/music/add-to-playlist-popover';
import { playbackBridge, usePlaybackState } from '@/components/music/playback-bridge';
import { TrackCard } from '@/components/music/track-card';
import { setMusicPreferenceAction } from '@/lib/actions/music';
import { avatarAt } from '@/lib/img';
import { readLocalMusicPreference, writeLocalMusicPreference } from '@/lib/music/local-pref';
import { musicActionErrorKey } from '@/lib/music/action-errors';
import type { MusicTrackRow } from '@/lib/music/queries';

interface Props {
  channel: {
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    accentColor: string | null;
  };
  tracks: MusicTrackRow[];
  isAnonymous: boolean;
  canSavePlaylists: boolean;
  musicPreference: {
    performanceId: string | null;
    autoplayEnabled: boolean;
    volume: number;
  };
}

export function ArtistPageClient({ channel, tracks, isAnonymous, canSavePlaylists, musicPreference }: Props) {
  const { t } = useI18n();
  const router = useRouter();
  const playlists = useMusicPlaylists();
  const playback = usePlaybackState();
  const [pendingTrackId, setPendingTrackId] = useState<string | null>(null);
  // The viewer's chosen track stays highlighted, as on /music.
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(musicPreference.performanceId);
  const [error, setError] = useState<string | null>(null);
  const [popoverState, setPopoverState] = useState<{ track: MusicTrackRow; anchor: HTMLElement | null } | null>(null);
  const [, startTransition] = useTransition();

  const accent = channel.accentColor ?? 'var(--ts-accent)';
  const avatar = avatarAt(channel.avatarUrl, 96);
  const playingTrackId = playback.isPlaying ? playback.trackId : null;
  const seedQueueIfOrphan = playlists.seedQueueIfOrphan;
  useEffect(() => {
    const first = tracks[0];
    if (first) {
      seedQueueIfOrphan(first, tracks, channel.displayName, {
        preview: !selectedTrackId && !playlists.currentTrack,
      });
    }
  }, [seedQueueIfOrphan, tracks, channel.displayName, selectedTrackId, playlists.currentTrack]);
  useEffect(() => {
    if (isAnonymous) setSelectedTrackId(readLocalMusicPreference().performanceId);
  }, [isAnonymous]);


  // Same persistence pattern as `_music-picker-client.tsx`'s `save()`. Anon
  // users write through `writeLocalMusicPreference`; signed-in users write
  // through the server action so the DB row stays in sync. The provider's
  // `playTrackInQueue` seeds the implicit queue with the artist's full song
  // list so skip / shuffle / repeat operate within the artist scope.
  function pickTrack(track: MusicTrackRow) {
    const prevTrackId = selectedTrackId;
    setError(null);
    setSelectedTrackId(track.id);
    setPendingTrackId(track.id);
    playlists.playTrackInQueue(track, tracks, channel.displayName);
    playbackBridge.playTrack(track, { selection: 'persisted' });

    if (isAnonymous) {
      const stored = readLocalMusicPreference();
      writeLocalMusicPreference({
        performanceId: track.id,
        autoplayEnabled: stored.autoplayEnabled,
        volume: stored.volume,
      });
      setPendingTrackId(null);
      return;
    }

    startTransition(async () => {
      const result = await setMusicPreferenceAction({
        performanceId: track.id,
        autoplayEnabled: musicPreference.autoplayEnabled,
        volume: musicPreference.volume,
      });
      setPendingTrackId(null);
      if (!result.ok) {
        setSelectedTrackId(prevTrackId);
        setError(t(musicActionErrorKey(result.error)));
        return;
      }
      router.refresh();
    });
  }

  function playAll() {
    const first = tracks[0];
    if (!first) return;
    pickTrack(first);
  }

  function openAddPopover(track: MusicTrackRow, anchor: HTMLElement | null) {
    if (!canSavePlaylists) return;
    setPopoverState({ track, anchor });
  }

  return (
    <div className="ts-music-artist" style={{ '--ts-shelf-accent': accent } as React.CSSProperties}>
      <header className="ts-music-artist__hero">
        <div className="ts-music-artist__avatar" aria-hidden>
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={avatar} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
          ) : (
            <span>{channel.displayName.slice(0, 1)}</span>
          )}
        </div>
        <div className="ts-music-artist__head-text">
          <div className="ts-music-artist__eyebrow">{t('music.artistEyebrow')}</div>
          <h1 className="ts-music-artist__title">{channel.displayName}</h1>
          <div className="ts-music-artist__sub">{t('music.channelShelfSub', { count: tracks.length })}</div>
        </div>
        <div className="ts-music-artist__actions">
          <button
            type="button"
            className="ts-btn ts-btn--primary ts-music-artist__play-all"
            onClick={playAll}
            disabled={tracks.length === 0}
          >
            <Icon name="play" size={14} /> {t('music.playAll')}
          </button>
        </div>
      </header>

      {error && <p className="ts-music-artist__error">{error}</p>}

      {tracks.length === 0 ? (
        <div className="ts-music-grid__empty">
          <Icon name="music" size={16} />
          <p>{t('music.artistEmpty')}</p>
        </div>
      ) : (
        <div className="ts-music-grid">
          {tracks.map((track) => (
            <TrackCard
              key={track.id}
              track={track}
              isSelected={selectedTrackId === track.id}
              isPlaying={playingTrackId === track.id}
              busy={pendingTrackId === track.id}
              canSavePlaylists={canSavePlaylists}
              onPlay={() => pickTrack(track)}
              onAdd={(anchor) => openAddPopover(track, anchor)}
            />
          ))}
        </div>
      )}

      {canSavePlaylists && popoverState && (
        <AddToPlaylistPopover
          track={popoverState.track}
          anchor={popoverState.anchor}
          onClose={() => setPopoverState(null)}
        />
      )}
    </div>
  );
}
