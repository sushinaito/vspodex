'use client';

import { useEffect } from 'react';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type { MusicTrackRow } from '@/lib/music/queries';
import { thumbAt } from '@/lib/img';
import { EqGlyph } from './eq-glyph';
import { playbackBridge, usePlaybackState } from './playback-bridge';
import { useStableThumb } from './use-stable-thumb';
import { formatDuration } from './utils';

interface Props {
  /** Tracks fetched for the picker — used to populate the rail when no
   *  playlist is active, so the user still sees a "what's available" list. */
  fallbackTracks: MusicTrackRow[];
  /** Track currently rendered by the hero (may not be in the queue items). */
  currentTrack: MusicTrackRow | null;
  /** Called after a row click mutates provider state, so the page can persist
   *  external queue picks through the same preference store as grid picks. */
  onTrackPicked?: (track: MusicTrackRow) => void;
  /** True when `currentTrack` is an unplayed suggestion (never auto-persisted). */
  suggested?: boolean;
}

/**
 * Spotify- / YouTube-Music-style queue rail. The active playlist is shown
 * as a stable rail — every track sits at its own row and stays there
 * regardless of play order. Skipping (e.g. shuffle jumping from #1 to #4)
 * doesn't "consume" or fade the in-between rows; only the currently-playing
 * track gets the accent + EQ. This keeps the rail readable as a scrub
 * surface (jump back, jump forward, reorder later) instead of a one-way
 * conveyor belt.
 */
export function QueueRail({ fallbackTracks, currentTrack, onTrackPicked, suggested = false }: Props) {
  const { t } = useI18n();
  const playlists = useMusicPlaylists();
  const playback = usePlaybackState();
  const sourcePlaylist = playlists.activePlaylist;
  // Prefer (1) the active playlist, (2) the implicit queue from
  // playTrackInQueue, (3) a fallback shelf of followed channels so the rail
  // isn't empty when the user lands on /music with no context.
  const queueItems = playlists.queueItems;
  const items = queueItems.length > 0
    ? queueItems
    : fallbackTracks
        .filter((t) => t.isFavoriteChannel)
        .slice(0, 12)
        .map((t) => ({ ...t, addedAt: '' }));
  const queueSourceLabel = playlists.queueSourceLabel;

  // Adopt orphan currentTracks (a track survived a refresh without a playlist
  // or queue context) into an implicit queue derived from the same shelf
  // we'd otherwise render as fallback. We key off the displayed `currentTrack`
  // prop rather than `playlists.currentTrack`, because the provider's slot
  // stays null for anonymous users (no localStorage hydration when userId is
  // null) — the playing track lives in the local-pref + LocalMusicPlayer
  // path. Passing the prop as a fallback lets the provider adopt it. The
  // provider no-ops once a queue or playlist is already set, so the call is
  // safe to fire on every dep change.
  const seedQueueIfOrphan = playlists.seedQueueIfOrphan;
  const followedLabel = t('music.followedChannels');
  const exploreLabel = t('music.exploreSource');
  useEffect(() => {
    if (!playlists.hydrated) return;
    if (!currentTrack) return;
    if (playlists.activePlaylistId) return;
    if (playlists.queueSourceLabel) return;
    // Prefer favorite-channel tracks for the seeded queue (matches the rail's
    // visual fallback). Fall back to the head of the explore catalog for
    // anyone with no follows yet — otherwise anonymous users with zero
    // favorites would still see "1 song" after a refresh.
    const favorites = fallbackTracks.filter((row) => row.isFavoriteChannel).slice(0, 12);
    const usingFavorites = favorites.length > 0;
    const shelf = usingFavorites ? favorites : fallbackTracks.slice(0, 12);
    if (shelf.length === 0) return;
    seedQueueIfOrphan(currentTrack, shelf, usingFavorites ? followedLabel : exploreLabel, { preview: suggested });
  }, [
    currentTrack,
    exploreLabel,
    fallbackTracks,
    followedLabel,
    playlists.activePlaylistId,
    playlists.hydrated,
    playlists.queueSourceLabel,
    seedQueueIfOrphan,
    suggested,
  ]);

  const currentTrackId = currentTrack?.id ?? null;
  const progressPercent = playback.duration > 0
    ? Math.min(100, Math.max(0, (playback.currentTime / playback.duration) * 100))
    : 0;
  const isLivePlaying = playback.isPlaying && playback.trackId === currentTrackId;
  const liveDuration = playback.duration > 0 ? playback.duration : null;

  function play(trackId: string) {
    const candidate = items.find((item) => item.id === trackId);
    let pickedTrack: MusicTrackRow | null = null;
    if (!candidate) {
      // Track isn't in the active rail — happens when the hero is showing a
      // one-shot pick that's not in any playlist. Seed the implicit queue
      // from the fallback shelf so skip controls keep working.
      const fallbackTrack = fallbackTracks.find((t) => t.id === trackId);
      if (!fallbackTrack) return;
      playlists.playTrackInQueue(fallbackTrack, fallbackTracks, t('music.followedChannels'));
      pickedTrack = fallbackTrack;
    } else if (sourcePlaylist) {
      playlists.playPlaylist(sourcePlaylist.id, trackId);
      pickedTrack = candidate;
    } else if (queueSourceLabel) {
      // Already in an implicit queue — keep it intact, just hop to the row.
      playlists.playTrack(candidate);
      pickedTrack = candidate;
    } else {
      // Rendering the fallback shelf because no playlist is active and the
      // user hasn't picked from the grid yet. Promote this click into a
      // real implicit queue from the shelf so subsequent skips work.
      playlists.playTrackInQueue(candidate, items, t('music.followedChannels'));
      pickedTrack = candidate;
    }
    if (pickedTrack) onTrackPicked?.(pickedTrack);
    if (pickedTrack) playbackBridge.playTrack(pickedTrack, {
      selection: onTrackPicked ? 'persisted' : 'prepared',
    });
  }

  // If the playing track isn't in the rail at all (one-shot from the picker),
  // surface it at the top so the user still sees what's playing. Otherwise
  // we render only the rail itself with the current row decorated in place.
  const standaloneCurrent = currentTrack && !items.some((item) => item.id === currentTrackId);
  const hasCurrentRow = items.some((item) => item.id === currentTrackId);

  return (
    <aside className="ts-music-queue" aria-label={t('music.queueAria')}>
      <div className="ts-music-queue__head">
        <div>
          <div className="ts-music-queue__label">{t('music.queueLabel')}</div>
          <div className="ts-music-queue__source">
            {queueSourceLabel
              ? t('music.queueFrom', { name: queueSourceLabel, count: items.length })
              : t('music.followedChannels')}
          </div>
        </div>
      </div>

      {standaloneCurrent && currentTrack && (
        <CurrentTile
          track={currentTrack}
          progressPercent={progressPercent}
          isPlaying={isLivePlaying}
        />
      )}

      {items.length === 0 ? (
        <p className="ts-music-queue__empty">
          {sourcePlaylist
            ? t('music.queueEmptyPlaylist')
            : t('music.queueEmptyFallback')}
        </p>
      ) : (
        <ol className={`ts-music-queue__list${hasCurrentRow ? ' has-current' : ''}`}>
          {items.map((item, idx) => {
            const isCurrent = item.id === currentTrackId;
            return (
              <QueueRow
                key={item.id}
                index={idx + 1}
                track={item}
                isCurrent={isCurrent}
                isPlaying={isCurrent && isLivePlaying}
                progressPercent={isCurrent ? progressPercent : 0}
                liveDurationSeconds={isCurrent ? liveDuration : null}
                onPlay={() => play(item.id)}
              />
            );
          })}
        </ol>
      )}
    </aside>
  );
}

function CurrentTile({
  track,
  progressPercent,
  isPlaying,
}: {
  track: MusicTrackRow;
  progressPercent: number;
  isPlaying: boolean;
}) {
  // Standalone tile renders at 64² (≈128² @ 2×). `useStableThumb` tries
  // maxres first for crispness and remembers tracks lacking a maxres pass
  // so re-mounts don't replay the placeholder-fetch flicker.
  const { src: thumb, ref: thumbRef, onLoad, onError } = useStableThumb(track.id, track.thumbnailUrl);
  return (
    <div className="ts-music-queue__current">
      <div className="ts-music-queue__current-art">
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
          <span className="ts-music-queue__current-empty" aria-hidden>
            {track.channel.displayName.slice(0, 1)}
          </span>
        )}
        <span className="ts-music-queue__current-eq">
          <EqGlyph bars={3} size={12} playing={isPlaying} />
        </span>
      </div>
      <div className="ts-music-queue__current-meta">
        <div className="ts-music-queue__current-title">{track.title}</div>
        <div className="ts-music-queue__current-chan">{track.channel.displayName}</div>
        <div className="ts-music-queue__current-prog">
          <div
            className="ts-music-queue__current-bar"
            style={{ '--ts-queue-progress': `${progressPercent}%` } as React.CSSProperties}
            aria-hidden
          >
            <i />
          </div>
        </div>
      </div>
    </div>
  );
}

function QueueRow({
  index,
  track,
  isCurrent,
  isPlaying,
  progressPercent,
  liveDurationSeconds,
  onPlay,
}: {
  index: number;
  track: MusicTrackRow;
  isCurrent: boolean;
  isPlaying: boolean;
  progressPercent: number;
  liveDurationSeconds: number | null;
  onPlay: () => void;
}) {
  // Prefer (1) the live YT duration when this row IS the playing track,
  // (2) the bridge's cached YT-confirmed duration if we've played this
  // track before, (3) the DB row as a last resort. The DB value is
  // occasionally wrong; this fallback chain lets the UI self-correct as
  // the user plays tracks.
  const displayDuration = liveDurationSeconds
    ?? playbackBridge.getKnownDuration(track.id)
    ?? track.durationSeconds;
  return (
    <li>
      <button
        type="button"
        className={`ts-music-queue__item${isCurrent ? ' is-current' : ''}`}
        onClick={onPlay}
        aria-current={isCurrent || undefined}
      >
        <span className="ts-music-queue__num" aria-hidden>
          {isCurrent ? <EqGlyph bars={3} size={12} playing={isPlaying} /> : index}
        </span>
        <QueueThumb track={track} />
        <div className="ts-music-queue__meta">
          <div className="ts-music-queue__item-title">{track.title}</div>
          <div className="ts-music-queue__item-chan">{track.channel.displayName}</div>
          {isCurrent && (
            <div
              className="ts-music-queue__item-bar"
              style={{ '--ts-queue-progress': `${progressPercent}%` } as React.CSSProperties}
              aria-hidden
            >
              <i />
            </div>
          )}
        </div>
        <span className="ts-music-queue__item-dur">{formatDuration(displayDuration)}</span>
      </button>
    </li>
  );
}

function QueueThumb({ track }: { track: MusicTrackRow }) {
  const thumb = thumbAt(track.thumbnailUrl, 'mq');
  return (
    <span className="ts-music-queue__thumb">
      {thumb ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
      ) : (
        <span className="ts-music-queue__thumb-empty" aria-hidden>
          <Icon name="music" size={11} />
        </span>
      )}
    </span>
  );
}
