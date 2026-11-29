'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { actionErrorText } from '@/lib/action-error';
import { saveChannelPlaylistAction } from '@/lib/actions/playlists';

interface Props {
  channelPlaylistId: string;
  /** Items in the channel playlist that map to a stream we've ingested. */
  matchedCount: number;
  /** Total items in the channel playlist. */
  totalCount: number;
}

type Saved = { name: string; imported: number; skipped: number };

/**
 * Imports a streamer-curated YouTube playlist into the signed-in user's
 * stream playlists. Only items whose YT video matched an ingested Tsubaki
 * stream are copied — the rest get dropped because the user wouldn't be
 * able to play them inside the app anyway. The matched/total badge tells
 * the user up-front what they'll get so the count change isn't a surprise.
 *
 * Disabled when there are zero matched items — the action would error and
 * a click would be pointless. Errors from the action (e.g. "Not signed in")
 * are shown inline rather than via a toast, since the page already has a
 * lot going on visually and a transient toast would be easy to miss.
 */
export function SaveChannelPlaylistButton({ channelPlaylistId, matchedCount, totalCount }: Props) {
  const { t } = useI18n();
  const [pending, start] = useTransition();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [error, setError] = useState<string | null>(null);

  const disabled = pending || matchedCount === 0 || saved !== null;

  const handleClick = () => {
    if (disabled) return;
    setError(null);
    start(async () => {
      const result = await saveChannelPlaylistAction(channelPlaylistId);
      if (result.ok) {
        setSaved({
          name: result.data.name,
          imported: result.data.imported,
          skipped: result.data.skipped,
        });
      } else {
        setError(actionErrorText(t, result.error));
      }
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      {/*
        Reusing the global `.ts-fav` class (same one as FavoriteButton) so the
        hover treatment — border + text shift to the user's customizable
        --ts-accent — stays consistent across action buttons. The previous
        hardcoded `tsubaki-600` ignored the user's accent preference.
      */}
      <button
        type="button"
        disabled={disabled}
        onClick={handleClick}
        className="ts-fav"
      >
        <span className="ts-fav__icon" aria-hidden>＋</span>
        <span>
          {pending ? t('channel.savePlaylistSaving') : t('channel.savePlaylist')}
        </span>
      </button>
      <span className="text-xs text-[hsl(var(--muted-foreground))]">
        {matchedCount === 0
          ? t('channel.savePlaylistNoneMatched')
          : t('channel.savePlaylistMatchedHint', { matched: matchedCount, total: totalCount })}
      </span>
      {saved && (
        <span className="text-xs text-[var(--ts-accent)]">
          {t('channel.savePlaylistSaved', { count: saved.imported })}{' '}
          <Link href="/playlist" className="underline hover:text-[var(--ts-accent-deep)]">
            {t('channel.savePlaylistOpen')}
          </Link>
        </span>
      )}
      {error && (
        <span className="text-xs text-red-600 dark:text-red-400">{error}</span>
      )}
    </div>
  );
}
