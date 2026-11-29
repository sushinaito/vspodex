'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Icon } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import type { PlaylistStream } from '@/lib/playlists/types';
import { LocalTime } from '@/components/local-time';
import { avatarAt, thumbAt } from '@/lib/img';

export function StreamPlaylistItems({ playlist, remove, reorder, clear }: {
  playlist: PlaylistStream[];
  remove: (id: string) => void;
  reorder: (sourceId: string, targetId: string) => void;
  clear: () => void;
}) {
  const { t } = useI18n();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const first = playlist[0] ? `/watch/${playlist[0].platform}/${playlist[0].platformVideoId}` : null;
  return (
    <section className="ts-playlist-section">
      <div className="ts-playlist__toolbar">
        <div className="ts-playlist__summary">
          <span className="ts-playlist__summary-num">{playlist.length}</span>
          <span>{t('playlist.streamCount')}</span>
        </div>
        <div className="ts-playlist__actions">
          {first ? (
            <Link href={first} prefetch={false} className="ts-btn ts-btn--primary">
              <Icon name="play" size={11} /> {t('playlist.playFirst')}
            </Link>
          ) : null}
          <button
            type="button"
            className="ts-btn ts-btn--ghost"
            onClick={() => {
              // Empties a saved playlist with no way back, so it asks first
              // (same rule as "Clear history").
              if (!window.confirm(t('playlist.clearConfirm'))) return;
              clear();
            }}
            disabled={playlist.length === 0}
          >
            <Icon name="x" size={11} /> {t('playlist.clear')}
          </button>
        </div>
      </div>

      {playlist.length === 0 ? (
        <div className="ts-playlist-section__empty">
          <span>{t('playlist.emptyStreams')}</span>
          <Link href="/" className="ts-btn ts-btn--ghost">
            <Icon name="plus" size={11} /> {t('playlist.addStreams')}
          </Link>
        </div>
      ) : (
        <div className="ts-playlist__list">
          {playlist.map((item, index) => {
            const href = `/watch/${item.platform}/${item.platformVideoId}`;
            const thumb = thumbAt(item.thumbnailUrl, 'mq');
            const avatar = avatarAt(item.channel.avatarUrl, 48);
            return (
              <article
                key={item.id}
                className={`ts-playlist__item${draggingId === item.id ? ' is-dragging' : ''}${dropTargetId === item.id ? ' is-drop-target' : ''}`}
                draggable
                title={t('music.dragToReorder')}
                onDragStart={(e) => {
                  setDraggingId(item.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', item.id);
                }}
                onDragOver={(e) => {
                  if (!draggingId || draggingId === item.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setDropTargetId(item.id);
                }}
                onDragLeave={() => {
                  setDropTargetId((id) => (id === item.id ? null : id));
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const sourceId = e.dataTransfer.getData('text/plain') || draggingId;
                  if (sourceId) reorder(sourceId, item.id);
                  setDraggingId(null);
                  setDropTargetId(null);
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDropTargetId(null);
                }}
              >
                <Link href={href} prefetch={false} className="ts-playlist__thumb" aria-label={item.title}>
                  {thumb ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={thumb}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span className="ts-playlist__thumb-empty" aria-hidden>
                      {item.channel.displayName.slice(0, 1)}
                    </span>
                  )}
                  <span className={`ts-playlist__platform ts-playlist__platform--${item.platform}`}>
                    <Icon name={item.platform} size={11} />
                  </span>
                </Link>
                <div className="ts-playlist__main">
                  <div className="ts-playlist__meta">
                    <span className="ts-playlist__index">{index + 1}</span>
                    <span>
                      <LocalTime date={item.addedAt} mode="relative" /> {t('playlist.addedSuffix')}
                    </span>
                  </div>
                  <Link href={href} prefetch={false} className="ts-playlist__title">
                    {item.title}
                  </Link>
                  <Link href={`/channel/${item.channel.slug}`} prefetch={false} className="ts-playlist__channel">
                    {avatar ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={avatar}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <span className="ts-playlist__avatar-fallback" aria-hidden>
                        {item.channel.displayName.slice(0, 1)}
                      </span>
                    )}
                    <span>{item.channel.displayName}</span>
                  </Link>
                </div>
                <div className="ts-playlist__item-actions">
                  <Link href={href} prefetch={false} className="ts-iconbtn" aria-label={t('playlist.watch')} title={t('playlist.watch')}>
                    <Icon name="play" size={11} />
                  </Link>
                  <button
                    type="button"
                    className="ts-iconbtn"
                    onClick={() => remove(item.id)}
                    aria-label={t('playlist.removeStreamAria', { name: item.channel.displayName })}
                    title={t('common.remove')}
                  >
                    <Icon name="x" size={12} />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
