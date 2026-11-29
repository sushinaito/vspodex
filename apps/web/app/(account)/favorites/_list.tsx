'use client';

import Link from 'next/link';
import { useEffect, useState, useTransition, useRef } from 'react';
import { reorderFavoritesAction, toggleFavoriteAction } from '@/lib/actions/favorites';
import { useFavorites } from '@/components/auth/favorites-provider';
import { paletteFor } from '@/components/console/palette';
import { LiveDot } from '@/components/console/icon';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import type { FavoriteRow } from '@/lib/favorites/queries';
import type { TranslationKey } from '@/lib/i18n';
import { moveRow, reinsertRow } from './_list-order';

interface Props {
  initial: FavoriteRow[];
  liveChannelIds: string[];
}

/** How long "Unfollowed · Undo" stays up before the unfollow is sent. */
const UNDO_MS = 5000;

interface PendingUnfollow {
  row: FavoriteRow;
  index: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Drag-reorderable channel chips for /favorites. Lives at the top of the
 * page so "edit order" is visually separate from "watch streams" (the
 * three Console tables below).
 *
 * Unfollow is deferred rather than undone: the chip leaves at once, the
 * request goes out when the undo window closes (or when the page unmounts),
 * and Undo just puts the chip back. Re-following instead would append the
 * channel at the end of the list and lose its place.
 */
export function FavoritesList({ initial, liveChannelIds }: Props) {
  const { t } = useI18n();
  const [rows, setRows] = useState(initial);
  const { setFavorited } = useFavorites();
  const [pending, start] = useTransition();
  const [error, setError] = useState<TranslationKey | null>(null);
  const [undo, setUndo] = useState<FavoriteRow | null>(null);
  const pendingUnfollow = useRef<PendingUnfollow | null>(null);
  const dragSrc = useRef<string | null>(null);
  const liveSet = new Set(liveChannelIds);

  function sendUnfollow({ row, index }: PendingUnfollow) {
    start(async () => {
      try {
        await toggleFavoriteAction(row.channelId, 'unfollow');
        // The shared set no longer refetches on the account/public
        // boundary, so report the change to every other control.
        setFavorited(row.channelId, false);
      } catch {
        setRows((rs) => reinsertRow(rs, row, index));
        setError('favorites.unfollowError');
      }
    });
  }

  /** Send a queued unfollow now (another unfollow, a reorder, or leaving the page). */
  function flushUnfollow() {
    const queued = pendingUnfollow.current;
    if (!queued) return;
    clearTimeout(queued.timer);
    pendingUnfollow.current = null;
    setUndo(null);
    sendUnfollow(queued);
  }

  // Leaving within the undo window still sends the unfollow. Fire-and-forget:
  // this component is gone, but the provider that tracks follows is not.
  useEffect(
    () => () => {
      const queued = pendingUnfollow.current;
      if (!queued) return;
      clearTimeout(queued.timer);
      pendingUnfollow.current = null;
      void toggleFavoriteAction(queued.row.channelId, 'unfollow')
        .then(() => setFavorited(queued.row.channelId, false))
        .catch(() => {});
    },
    [setFavorited],
  );

  function unfollow(row: FavoriteRow) {
    flushUnfollow();
    setError(null);
    const index = rows.findIndex((r) => r.id === row.id);
    if (index < 0) return;
    setRows(rows.filter((r) => r.id !== row.id));
    setUndo(row);
    const timer = setTimeout(flushUnfollow, UNDO_MS);
    pendingUnfollow.current = { row, index, timer };
  }

  function undoUnfollow() {
    const queued = pendingUnfollow.current;
    if (!queued) return;
    clearTimeout(queued.timer);
    pendingUnfollow.current = null;
    setUndo(null);
    setRows((rs) => reinsertRow(rs, queued.row, queued.index));
  }

  function saveOrder(next: FavoriteRow[]) {
    if (next === rows) return;
    // The order sent must describe the whole list, so settle a queued
    // unfollow first rather than reordering around a row about to vanish.
    flushUnfollow();
    const previous = rows;
    setRows(next);
    setError(null);
    start(async () => {
      try {
        await reorderFavoritesAction(next.map((r) => r.id));
      } catch {
        setRows(previous);
        setError('favorites.reorderError');
      }
    });
  }

  function moveItem(srcId: string, dstId: string) {
    if (srcId === dstId) return;
    const dstIdx = rows.findIndex((r) => r.id === dstId);
    if (dstIdx < 0) return;
    saveOrder(moveRow(rows, srcId, dstIdx));
  }

  if (rows.length === 0 && !undo && !error) return null;

  return (
    <>
      <div className="ts-fol-channels" role="list">
        {rows.map((r, index) => {
          const accent = paletteFor(r.channelId);
          const isLive = liveSet.has(r.channelId);
          const avatar = avatarAt(r.channel.avatarUrl, 80);
          const name = r.channel.displayName;
          return (
            <div
              key={r.id}
              role="listitem"
              draggable
              onDragStart={() => {
                dragSrc.current = r.id;
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (dragSrc.current) moveItem(dragSrc.current, r.id);
                dragSrc.current = null;
              }}
              className={`ts-fol-channel${isLive ? ' is-live' : ''}`}
              style={{ ['--row-accent' as string]: accent.cssVar, opacity: pending ? 0.85 : 1 }}
            >
              {avatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={avatar}
                  alt=""
                  className="ts-fol-channel__avatar"
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="ts-fol-channel__avatar-fallback" aria-hidden>
                  {name.slice(0, 1)}
                </span>
              )}
              <Link href={`/channel/${r.channel.slug}`} prefetch={false} className="ts-fol-channel__info">
                <div className="ts-fol-channel__name">{name}</div>
                <div className="ts-fol-channel__status">
                  {isLive ? (
                    <>
                      <LiveDot size={5} /> {t('nav.liveShort')}
                    </>
                  ) : (
                    <span>{r.channel.primaryPlatform}</span>
                  )}
                </div>
              </Link>
              {/* Keyboard and touch alternative to dragging. */}
              <div className="ts-fol-channel__move">
                <button
                  type="button"
                  disabled={index === 0}
                  onClick={() => saveOrder(moveRow(rows, r.id, index - 1))}
                  aria-label={t('favorites.moveUp', { name })}
                  title={t('favorites.moveUp', { name })}
                >
                  ↑
                </button>
                <button
                  type="button"
                  disabled={index === rows.length - 1}
                  onClick={() => saveOrder(moveRow(rows, r.id, index + 1))}
                  aria-label={t('favorites.moveDown', { name })}
                  title={t('favorites.moveDown', { name })}
                >
                  ↓
                </button>
              </div>
              <button
                type="button"
                className="ts-fol-channel__remove"
                onClick={() => unfollow(r)}
                aria-label={t('favorites.removeAria', { name })}
                title={t('channels.unfollowAria', { name })}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
      {undo && (
        <p className="ts-fol-notice" role="status">
          <span>{t('favorites.unfollowed', { name: undo.channel.displayName })}</span>
          <span aria-hidden>·</span>
          <button type="button" className="ts-fol-notice__undo" onClick={undoUnfollow}>
            {t('favorites.undo')}
          </button>
        </p>
      )}
      {error && (
        <p className="ts-fol-notice ts-fol-notice--error" role="alert">
          {t(error)}
        </p>
      )}
    </>
  );
}
