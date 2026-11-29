'use client';

import Link from 'next/link';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type { MusicPlaylistTrack } from '@/lib/playlists/types';
import { EqGlyph } from '@/components/music/eq-glyph';
import { playbackBridge, usePlaybackState } from '@/components/music/playback-bridge';
import { formatDuration } from '@/components/music/utils';
import { thumbAt } from '@/lib/img';
import './playlist-anon.css';

/**
 * Signed-out /playlist surface. Anonymous users can already play and queue
 * music (see `MusicPlaylistProvider` + `/music`), persisted in localStorage —
 * but they have no DB-backed saved playlists (every mutator early-returns when
 * `canSave` is false). So instead of a hard login wall, we surface whatever
 * local state the provider exposes anonymously:
 *
 *   - `currentTrack`  — the track that was playing, rehydrated from the anon
 *                       localStorage slot.
 *   - `queueItems`    — the implicit queue (from `playTrackInQueue` /
 *                       `seedQueueIfOrphan` on /music), also rehydrated.
 *
 * Saved playlists (`playlists`) are intentionally always empty for anons, so
 * we don't render a "music playlists" tab here — just the queue + a nudge to
 * log in for cross-device sync.
 *
 * The signed-in experience is unaffected: `page.tsx` only mounts this when
 * there's no session and renders the unchanged `PlaylistClient` otherwise.
 */
export function AnonPlaylistClient() {
  const { t } = useI18n();
  const playlists = useMusicPlaylists();
  const playback = usePlaybackState();

  if (!playlists.hydrated) {
    return (
      <div className="ts-playlist" aria-busy="true">
        <SyncBanner />
        <div className="ts-playlist__skeleton" />
      </div>
    );
  }

  const currentTrack = playlists.currentTrack;
  const queueItems = playlists.queueItems;
  const currentTrackId = currentTrack?.id ?? null;
  // Mirror QueueRail: only treat the playing track as "live" when the bridge
  // confirms it's the active iframe track.
  const isLivePlaying = playback.isPlaying && playback.trackId === currentTrackId;
  const liveDuration = playback.duration > 0 ? playback.duration : null;

  // The current track may be a one-shot pick that isn't part of the queue
  // (e.g. played from a channel page, then the queue was never seeded). Surface
  // it as a standalone row above the list so the user always sees what's
  // playing — same approach as QueueRail's `standaloneCurrent`.
  const currentInQueue = currentTrackId !== null
    && queueItems.some((item) => item.id === currentTrackId);
  const standaloneCurrent = currentTrack && !currentInQueue ? currentTrack : null;

  const isEmpty = queueItems.length === 0 && currentTrack === null;
  if (isEmpty) {
    return (
      <div className="ts-playlist">
        <SyncBanner />
        <div className="ts-playlist-empty ts-playlist-anon__empty">
          <Icon name="music" size={20} />
          <h2>{t('playlist.anonEmptyTitle')}</h2>
          <p>{t('playlist.anonEmptyBody')}</p>
          <div className="ts-playlist-empty__actions">
            <Link href="/music" className="ts-btn ts-btn--primary">
              <Icon name="music" size={12} /> {t('playlist.browseMusic')}
              <Icon name="chevR" size={11} />
            </Link>
          </div>
        </div>
      </div>
    );
  }

  function play(track: MusicPlaylistTrack) {
    playlists.playTrack(track, playlists.activePlaylistId);
    playbackBridge.playTrack(track, { selection: 'prepared' });
  }

  const sourceLabel = playlists.queueSourceLabel;
  const rowCount = queueItems.length + (standaloneCurrent ? 1 : 0);
  const hasCurrentRow = currentInQueue || standaloneCurrent !== null;

  return (
    <div className="ts-playlist ts-playlist-anon">
      <SyncBanner />

      <section className="ts-playlist-anon__queue" aria-label={t('music.queueAria')}>
        <header className="ts-playlist-anon__queue-head">
          <span className="ts-playlist-anon__queue-label">{t('music.queueLabel')}</span>
          <span className="ts-playlist-anon__queue-source">
            {sourceLabel
              ? t('music.queueFrom', { name: sourceLabel, count: rowCount })
              : t('music.followedChannels')}
          </span>
        </header>

        <ol className={`ts-music-queue__list${hasCurrentRow ? ' has-current' : ''}`}>
          {standaloneCurrent && (
            <QueueRow
              track={standaloneCurrent}
              index={1}
              isCurrent
              isPlaying={isLivePlaying}
              liveDurationSeconds={liveDuration}
              onPlay={() => play(standaloneCurrent)}
              playLabel={t('playlist.playTrackAria', { title: standaloneCurrent.title })}
            />
          )}
          {queueItems.map((item, idx) => {
            const isCurrent = item.id === currentTrackId;
            return (
              <QueueRow
                key={item.id}
                track={item}
                index={idx + 1 + (standaloneCurrent ? 1 : 0)}
                isCurrent={isCurrent}
                isPlaying={isCurrent && isLivePlaying}
                liveDurationSeconds={isCurrent ? liveDuration : null}
                onPlay={() => play(item)}
                playLabel={t('playlist.playTrackAria', { title: item.title })}
              />
            );
          })}
        </ol>
      </section>
    </div>
  );
}

function SyncBanner() {
  const { t } = useI18n();
  return (
    <div className="ts-playlist-anon__nudge" role="note">
      <span className="ts-playlist-anon__nudge-icon" aria-hidden>
        <Icon name="link" size={15} />
      </span>
      <span className="ts-playlist-anon__nudge-text">{t('playlist.syncNudge')}</span>
      <Link href="/login?next=/playlist" className="ts-btn ts-btn--primary ts-btn--sm">
        {t('auth.login')}
      </Link>
    </div>
  );
}

function QueueRow({
  track,
  index,
  isCurrent,
  isPlaying,
  liveDurationSeconds,
  onPlay,
  playLabel,
}: {
  track: MusicPlaylistTrack;
  index: number;
  isCurrent: boolean;
  isPlaying: boolean;
  liveDurationSeconds: number | null;
  onPlay: () => void;
  playLabel: string;
}) {
  // Duration fallback chain mirrors QueueRail: live YT duration → bridge's
  // cached YT-confirmed value → DB row (occasionally stale).
  const displayDuration = liveDurationSeconds
    ?? playbackBridge.getKnownDuration(track.id)
    ?? track.durationSeconds;
  const thumb = thumbAt(track.thumbnailUrl, 'mq');
  return (
    <li>
      <button
        type="button"
        className={`ts-music-queue__item${isCurrent ? ' is-current' : ''}`}
        onClick={onPlay}
        aria-current={isCurrent || undefined}
        aria-label={playLabel}
      >
        <span className="ts-music-queue__num" aria-hidden>
          {isCurrent ? <EqGlyph bars={3} size={12} playing={isPlaying} /> : index}
        </span>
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
        <div className="ts-music-queue__meta">
          <div className="ts-music-queue__item-title">{track.title}</div>
          <div className="ts-music-queue__item-chan">{track.channel.displayName}</div>
        </div>
        <span className="ts-music-queue__item-dur">{formatDuration(displayDuration)}</span>
      </button>
    </li>
  );
}
