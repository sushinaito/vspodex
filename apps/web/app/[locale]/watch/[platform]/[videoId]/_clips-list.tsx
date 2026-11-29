'use client';

import type { ClipCardRow } from '@/lib/clips/queries';
import { ClipsGrid, useClipBlocklist } from './_clips-grid';

export { WATCH_CLIPS_INITIAL_LIMIT } from './_clips-grid';

interface Props {
  clips: ClipCardRow[];
  signedIn: boolean;
  favoriteIds: string[];
  blockedClipIds: string[];
  blockedChannelIds: string[];
}

/**
 * A plain clip rail under a heading the CALLER supplies — the channel page's
 * clips tab. The watch page's own panel is WatchClipsPanel, which adds the
 * language/Shorts control to the same grid.
 *
 * Exists as a client component purely so the user's blocklists can be applied,
 * and so blocking a card removes it immediately, while the clip list itself
 * stays a cached server query.
 */
export function WatchClipsList({
  clips,
  signedIn,
  favoriteIds,
  blockedClipIds,
  blockedChannelIds,
}: Props) {
  const { visible, blockClip, blockChannel } = useClipBlocklist(
    clips,
    blockedClipIds,
    blockedChannelIds,
  );
  if (visible.length === 0) return null;

  return (
    <ClipsGrid
      clips={visible}
      signedIn={signedIn}
      favoriteIds={favoriteIds}
      onBlocked={blockClip}
      onChannelBlocked={blockChannel}
    />
  );
}
