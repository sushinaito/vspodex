'use client';

import { useEffect, useState } from 'react';
import { useViewer } from '@/components/auth/viewer-provider';
import { getUserClipStateAction } from '@/lib/actions/clips';
import type { ClipCardRow, UserClipState } from '@/lib/clips/queries';
import { WatchClipsList } from '../../watch/[platform]/[videoId]/_clips-list';

interface Props {
  clips: ClipCardRow[];
}

const ANONYMOUS: UserClipState = { favoriteIds: [], blockedClipIds: [], blockedChannelIds: [] };

/**
 * The channel page's clip rail, with the viewer's favourites and blocklists
 * resolved on the client.
 *
 * `/channel/[slug]` is CDN-cached and the CDN keys on the URL alone, so the
 * server-rendered HTML has to be identical for every viewer — see
 * `getUserClipStateAction`. The server therefore renders the anonymous rail;
 * once the viewer provider knows someone is signed in, this fetches their
 * state and remounts the list with it (`WatchClipsList` copies the blocklists
 * into state at mount, so a `key` change is what applies them). The rail is
 * hidden in between so a clip the viewer blocked does not flash before the
 * answer lands; anonymous viewers never enter that branch and see the
 * server-rendered rail throughout.
 */
export function ChannelClipsList({ clips }: Props) {
  const { supabaseUserId, ready } = useViewer();
  const [userState, setUserState] = useState<UserClipState | null>(null);

  useEffect(() => {
    if (!ready || !supabaseUserId) {
      setUserState(null);
      return;
    }
    let cancelled = false;
    void getUserClipStateAction()
      .then((state) => {
        if (!cancelled) setUserState(state ?? ANONYMOUS);
      })
      .catch(() => {
        // A failed read degrades to the anonymous rail rather than an empty
        // section; the favourite/block buttons still authorise server-side.
        if (!cancelled) setUserState(ANONYMOUS);
      });
    return () => {
      cancelled = true;
    };
  }, [ready, supabaseUserId]);

  const signedIn = ready && supabaseUserId !== null;
  if (signedIn && userState === null) return null;

  const state = userState ?? ANONYMOUS;
  return (
    <WatchClipsList
      key={signedIn ? `viewer:${supabaseUserId}` : 'anonymous'}
      clips={clips}
      signedIn={signedIn}
      favoriteIds={state.favoriteIds}
      blockedClipIds={state.blockedClipIds}
      blockedChannelIds={state.blockedChannelIds}
    />
  );
}
