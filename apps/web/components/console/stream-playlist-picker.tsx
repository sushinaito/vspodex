'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { usePlaylist } from '@/components/console/queue-provider';
import type { PlaylistStreamInput } from '@/lib/playlists/types';
import { thumbAt } from '@/lib/img';

interface Props {
  stream: PlaylistStreamInput;
  /** Anchor element retained for outside-click detection so clicking the
   *  trigger button doesn't immediately close the popover. */
  anchor: HTMLElement | null;
  onClose: () => void;
}

export function StreamPlaylistPicker({ stream, anchor, onClose }: Props) {
  const { t } = useI18n();
  const playlist = usePlaylist();
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const newNameRef = useRef<HTMLInputElement | null>(null);
  const [mounted, setMounted] = useState(false);

  const sortedPlaylists = useMemo(() => playlist.playlists, [playlist.playlists]);
  const streamThumb = thumbAt(stream.thumbnailUrl, 'mq');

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

  function togglePlaylist(playlistId: string) {
    if (!playlist.canSave) return;
    if (playlist.isInPlaylist(playlistId, stream.id)) {
      playlist.removeFromPlaylistById(playlistId, stream.id);
    } else {
      playlist.addToPlaylistById(playlistId, stream);
    }
  }

  function commitNew() {
    if (!playlist.canSave) {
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
    void playlist.createPlaylist(trimmed, stream);
    setCreating(false);
    setNewName('');
  }

  if (!mounted || !playlist.canSave) return null;

  const popover = (
    <div
      ref={popoverRef}
      className="ts-music-add-popover"
      role="dialog"
      aria-label={t('stream.addToPlaylistTitle')}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="ts-music-add-popover__head">
        {streamThumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={streamThumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
        ) : (
          <span className="ts-music-add-popover__art-empty" aria-hidden>
            {stream.channel.displayName.slice(0, 1)}
          </span>
        )}
        <div>
          <div className="ts-music-add-popover__eyebrow">{t('stream.addToPlaylistTitle')}</div>
          <div className="ts-music-add-popover__title" title={stream.title}>{stream.title}</div>
        </div>
        <button
          type="button"
          className="ts-music-add-popover__close"
          onClick={onClose}
          aria-label={t('stream.closePlaylistPicker')}
        >
          <Icon name="x" size={12} />
        </button>
      </div>
      <div className="ts-music-add-popover__body">
        {sortedPlaylists.length === 0 ? (
          <p className="ts-music-add-popover__empty">{t('stream.noPlaylists')}</p>
        ) : (
          <ul className="ts-music-add-popover__list">
            {sortedPlaylists.map((pl) => {
              const checked = playlist.isInPlaylist(pl.id, stream.id);
              return (
                <li key={pl.id}>
                  <button
                    type="button"
                    className={`ts-music-add-popover__row${checked ? ' is-checked' : ''}`}
                    onClick={() => togglePlaylist(pl.id)}
                  >
                    <span className={`ts-music-add-popover__check${checked ? ' is-checked' : ''}`} aria-hidden>
                      {checked && <Icon name="check" size={11} />}
                    </span>
                    <span className="ts-music-add-popover__name">{pl.name}</span>
                    <span className="ts-music-add-popover__count">{pl.streamIds.length}</span>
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
              placeholder={t('stream.playlistName')}
              onChange={(event) => setNewName(event.target.value)}
              onBlur={commitNew}
              aria-label={t('stream.playlistNameAria')}
            />
            <button type="submit" aria-label={t('stream.playlistCreate')}>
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
            {t('stream.createNewPlaylist')}
          </button>
        )}
      </div>
    </div>
  );

  return createPortal(popover, document.body);
}
