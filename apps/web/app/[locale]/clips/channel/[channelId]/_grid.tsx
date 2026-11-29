'use client';

import { useMemo, useState } from 'react';
import { ClipCard } from '@/components/clips/clip-card';
import type { ClipCardRow } from '@/lib/clips/queries';

interface Props {
  clips: ClipCardRow[];
  signedIn: boolean;
  favoriteIds: string[];
  blockedClipIds: string[];
}

/**
 * Client half of the clip-channel page: applies the viewer's per-clip
 * blocklist and lets a "hide" click remove the card immediately, while the
 * list itself stays a server query.
 *
 * Unlike the /clips feed there is no channel-level blocklist filtering here —
 * you are looking at exactly one clipper, and hiding it from its own page
 * would leave a blank screen with no way back. The card's hide-clipper button
 * still works; it just takes effect on the surfaces that aggregate.
 */
export function ClipChannelGrid({ clips, signedIn, favoriteIds, blockedClipIds }: Props) {
  const [hidden, setHidden] = useState(() => new Set(blockedClipIds));
  const favorites = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  const visible = clips.filter((c) => !hidden.has(c.id));

  return (
    <div className="ts-clips__grid">
      {visible.map((clip) => (
        <ClipCard
          key={clip.id}
          clip={clip}
          signedIn={signedIn}
          favorited={favorites.has(clip.id)}
          onBlocked={(c) => setHidden((prev) => new Set(prev).add(c.id))}
        />
      ))}
    </div>
  );
}
