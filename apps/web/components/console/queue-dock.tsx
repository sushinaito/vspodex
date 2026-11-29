'use client';

import Link from 'next/link';
import { useState } from 'react';
import { usePlaylist } from './queue-provider';
import { Icon } from './icon';
import { paletteFor } from './palette';
import { useI18n } from '@/components/i18n-provider';
import { thumbAt } from '@/lib/img';

/**
 * Floating bottom-right dock listing the first few watch-later playlist items.
 * The full playlist is managed on `/playlist`; the primary action opens the
 * first saved stream without touching the watch page's multi-view state.
 */
export function PlaylistDock() {
  const { t } = useI18n();
  const { playlist, hydrated, canSave, remove, reorder, clear, firstHref } = usePlaylist();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  if (!hydrated || !canSave || playlist.length === 0) return null;
  const href = firstHref();
  const previewItems = playlist.slice(0, 4);
  return (
    <div className="ts-queue-dock" role="region" aria-label={t('stream.watchLaterDockAria')}>
      <div className="ts-queue-dock__header">
        <div className="ts-queue-dock__label">
          <Icon name="list" size={12} />
          <span>{t('playlist.title')}</span>
          <span className="ts-queue-dock__count">{playlist.length}</span>
        </div>
        <button type="button" onClick={() => clear()} className="ts-queue-dock__clear" aria-label={t('stream.clearWatchLater')}>
          <Icon name="x" size={11} /> {t('playlist.clear')}
        </button>
      </div>
      <div className="ts-queue-dock__slots">
        {previewItems.map((s) => {
          const accent = paletteFor(s.channel.id);
          const thumb = thumbAt(s.thumbnailUrl, 'mq');
          const watchHref = `/watch/${s.platform}/${s.platformVideoId}`;
          return (
            <div
              key={s.id}
              className={`ts-queue-dock__slot is-filled${draggingId === s.id ? ' is-dragging' : ''}${dropTargetId === s.id ? ' is-drop-target' : ''}`}
              style={{ ['--row-accent' as string]: accent.cssVar }}
              title={`${s.channel.displayName} — ${s.title}`}
              draggable
              onDragStart={(e) => {
                setDraggingId(s.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', s.id);
              }}
              onDragOver={(e) => {
                if (!draggingId || draggingId === s.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                setDropTargetId(s.id);
              }}
              onDragLeave={() => {
                setDropTargetId((id) => (id === s.id ? null : id));
              }}
              onDrop={(e) => {
                e.preventDefault();
                const sourceId = e.dataTransfer.getData('text/plain') || draggingId;
                if (sourceId) reorder(sourceId, s.id);
                setDraggingId(null);
                setDropTargetId(null);
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDropTargetId(null);
              }}
            >
              <Link href={watchHref} prefetch={false} className="ts-queue-dock__slot-link" aria-label={t('playlist.watchAria', { title: s.title })}>
                {thumb ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={thumb}
                    alt=""
                    className="ts-queue-dock__slot-thumb"
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="ts-queue-dock__slot-thumb ts-queue-dock__slot-thumb--empty" aria-hidden>
                    {s.channel.displayName.slice(0, 1)}
                  </span>
                )}
                <span className="ts-queue-dock__slot-name">{s.channel.displayName}</span>
              </Link>
              <button
                type="button"
                className="ts-queue-dock__slot-x"
                onClick={(e) => {
                  e.stopPropagation();
                  remove(s.id);
                }}
                aria-label={t('playlist.removeStreamAria', { name: s.channel.displayName })}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
      <div className="ts-queue-dock__actions">
        <Link href="/playlist" prefetch={false} className="ts-btn ts-btn--ghost">
          <Icon name="list" size={11} /> {t('playlist.manage')}
        </Link>
        {href ? (
          <Link href={href} prefetch={false} className="ts-btn ts-btn--primary">
            <Icon name="play" size={11} /> {t('playlist.playFirst')}
          </Link>
        ) : null}
      </div>
    </div>
  );
}
