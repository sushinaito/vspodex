'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { useMusicPlaylists } from '@/components/music-playlist-provider';
import type { MusicTrackRow } from '@/lib/music/queries';
import { thumbAt } from '@/lib/img';
import { useUsageExposure } from '@/lib/usage/exposure';

interface Props {
  track: MusicTrackRow;
  /** Anchor element retained for outside-click detection so clicking the
   *  trigger button doesn't immediately close the popover. The popover itself
   *  is always centered — anchor positioning was removed because it caused a
   *  visible flash from anchor-edge to viewport-center on first paint. */
  anchor: HTMLElement | null;
  onClose: () => void;
}

export function AddToPlaylistPopover({ track, anchor, onClose }: Props) {
  const { t } = useI18n();
  const playlists = useMusicPlaylists();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const newNameRef = useRef<HTMLInputElement | null>(null);
  const [mounted, setMounted] = useState(false);

  const sortedPlaylists = useMemo(() => playlists.playlists, [playlists.playlists]);
  const trackThumb = thumbAt(track.thumbnailUrl, 'mq');
  useUsageExposure('playlists', playlists.canSave);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [onClose]);

  useEffect(() => {
    function handlePointer(event: MouseEvent) {
      if (!popoverRef.current) return;
      const target = event.target as Node;
      if (popoverRef.current.contains(target)) return;
      if (anchor && anchor.contains(target)) return;
      onClose();
    }
    window.addEventListener('mousedown', handlePointer);
    return () => window.removeEventListener('mousedown', handlePointer);
  }, [anchor, onClose]);

  useEffect(() => {
    if (creating) newNameRef.current?.focus();
  }, [creating]);

  const togglePlaylist = useCallback(
    (playlistId: string) => {
      if (!playlists.canSave) return;
      if (playlists.hasTrack(playlistId, track.id)) {
        playlists.removeTrack(playlistId, track.id);
      } else {
        playlists.addTrack(playlistId, track);
      }
    },
    [playlists, track],
  );

  function commitNew() {
    if (!playlists.canSave) {
      setCreating(false);
      setNewName('');
      return;
    }
    const trimmed = newName.trim();
    if (!trimmed) {
      setCreating(false);
      setNewName('');
      return;
    }
    playlists.createPlaylistWithTrack(trimmed, track);
    setCreating(false);
    setNewName('');
  }

  if (!mounted || !playlists.canSave) return null;

  const popover = (
    <div
      ref={popoverRef}
      className="ts-music-add-popover"
      role="dialog"
      aria-label={t('music.addTrackToPlaylist', { title: track.title })}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="ts-music-add-popover__head">
        {trackThumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={trackThumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
        ) : (
          <span className="ts-music-add-popover__art-empty" aria-hidden>
            {track.channel.displayName.slice(0, 1)}
          </span>
        )}
        <div>
          <div className="ts-music-add-popover__eyebrow">{t('music.addToPlaylistTitle')}</div>
          <div className="ts-music-add-popover__title" title={track.title}>{track.title}</div>
        </div>
        <button type="button" className="ts-music-add-popover__close" onClick={onClose} aria-label={t('music.close')}>
          <Icon name="x" size={12} />
        </button>
      </div>
      <div className="ts-music-add-popover__body">
        {sortedPlaylists.length === 0 ? (
          <p className="ts-music-add-popover__empty">{t('music.noPlaylists')}</p>
        ) : (
          <ul className="ts-music-add-popover__list">
            {sortedPlaylists.map((playlist) => {
              const checked = playlists.hasTrack(playlist.id, track.id);
              return (
                <li key={playlist.id}>
                  <button
                    type="button"
                    className={`ts-music-add-popover__row${checked ? ' is-checked' : ''}`}
                    onClick={() => togglePlaylist(playlist.id)}
                  >
                    <span className={`ts-music-add-popover__check${checked ? ' is-checked' : ''}`} aria-hidden>
                      {checked && <Icon name="check" size={11} />}
                    </span>
                    <span className="ts-music-add-popover__name">{playlist.name}</span>
                    <span className="ts-music-add-popover__count">{playlist.items.length}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {creating ? (
          <form
            className="ts-music-add-popover__new is-form"
            onSubmit={(event) => {
              event.preventDefault();
              commitNew();
            }}
          >
            <input
              ref={newNameRef}
              type="text"
              value={newName}
              maxLength={48}
              placeholder={t('music.playlistName')}
              onChange={(event) => setNewName(event.target.value)}
              onBlur={commitNew}
              aria-label={t('music.newPlaylistNameAria')}
            />
            <button type="submit" aria-label={t('music.create')}>
              <Icon name="check" size={11} />
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="ts-music-add-popover__new"
            onClick={() => setCreating(true)}
          >
            <Icon name="plus" size={12} />
            {t('music.createNewPlaylist')}
          </button>
        )}
      </div>
    </div>
  );

  return createPortal(popover, document.body);
}
