'use client';

import { useMemo, useState } from 'react';
import { ClipCard } from '@/components/clips/clip-card';
import { useI18n } from '@/components/i18n-provider';
import type { ClipCardRow } from '@/lib/clips/queries';

export const WATCH_CLIPS_INITIAL_LIMIT = 5;

/**
 * The viewer's blocklist, applied in the browser.
 *
 * Lives here rather than in SQL so the clip queries stay user-agnostic and
 * cacheable — see the header of lib/clips/queries.ts. A hook rather than a
 * component because both clip surfaces that use this grid (the watch panel
 * and the channel tab) need the surviving rows for their own layout
 * decisions, not just for rendering.
 */
export function useClipBlocklist(
  clips: ClipCardRow[],
  blockedClipIds: string[],
  blockedChannelIds: string[],
) {
  const [hiddenClips, setHiddenClips] = useState(() => new Set(blockedClipIds));
  const [hiddenChannels, setHiddenChannels] = useState(() => new Set(blockedChannelIds));

  const visible = useMemo(
    () => clips.filter((c) => !hiddenClips.has(c.id) && !hiddenChannels.has(c.clipChannel.id)),
    [clips, hiddenClips, hiddenChannels],
  );

  return {
    visible,
    blockClip: (id: string) => setHiddenClips((prev) => new Set(prev).add(id)),
    blockChannel: (id: string) => setHiddenChannels((prev) => new Set(prev).add(id)),
  };
}

interface Props {
  clips: ClipCardRow[];
  signedIn: boolean;
  favoriteIds: string[];
  onBlocked: (id: string) => void;
  onChannelBlocked: (id: string) => void;
}

/**
 * Card grid plus its "Show more" toggle — the part every clip rail shares.
 *
 * Expansion is local state, so a caller that swaps `clips` for a different
 * set (the watch panel, when its filter changes) should remount this with a
 * `key`: an expanded run belongs to the list the viewer was looking at, not
 * the one they just asked for.
 */
export function ClipsGrid({ clips, signedIn, favoriteIds, onBlocked, onChannelBlocked }: Props) {
  const [expanded, setExpanded] = useState(false);
  const favorites = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  const { t } = useI18n();

  const hasMore = clips.length > WATCH_CLIPS_INITIAL_LIMIT;
  const displayed = expanded ? clips : clips.slice(0, WATCH_CLIPS_INITIAL_LIMIT);

  return (
    <>
      <div className="ts-watch-clips__list">
        {displayed.map((clip) => (
          <ClipCard
            key={clip.id}
            clip={clip}
            signedIn={signedIn}
            favorited={favorites.has(clip.id)}
            onBlocked={(c) => onBlocked(c.id)}
            onChannelBlocked={onChannelBlocked}
          />
        ))}
      </div>
      {hasMore && (
        <button
          type="button"
          className="ts-watch-clips__more"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? t('common.showLess') : t('common.showMore')}
        </button>
      )}
    </>
  );
}
