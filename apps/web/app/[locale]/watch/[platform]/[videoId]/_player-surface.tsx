'use client';
import { useMemo } from 'react';
import { useCollaboratorRefresh } from './_collaborator-refresh';

import { Player } from './_player';
import type { ExternalCollaboratorCandidate } from '@/lib/streams/multi-view-suggest';
import { MultiViewSurface } from './_multi-view';
import type { LiveCandidate, MultiViewPrimary, SelectedItem } from './_multi-view/model';

/** `MultiViewPrimary` plus watch-player lifecycle fields. */
export interface PrimaryStream extends MultiViewPrimary {
  status: 'scheduled' | 'live' | 'ended';
  /**
   * Resume point for the primary tile, from the viewer's saved watch progress
   * or an explicit `?t=` link. Null for live streams and first-time viewers.
   */
  startSeconds?: number | null;
}

/**
 * Owns the player slot of the watch page. The platform player mounts
 * immediately, so Twitch exposes its native play state without an extra app
 * facade. Multi-view owns the surrounding layout and secondary tiles.
 *
 * The page itself is an RSC, so communication with the toolbar button uses
 * the small custom-event bus in `_multi-view-signals.ts`.
 */
export function PlayerSurface({
  primary,
  externalCandidates = [],
  extraCandidates = [],
  initialActivation = null,
  eventExternalCandidates = EMPTY_EXTERNAL,
  eventExtraCandidates = EMPTY_EXTRA,
  inferredExtraCandidates = EMPTY_EXTRA,
}: {
  primary: PrimaryStream;
  /**
   * External collaborator temp pages of this host (server-computed). They
   * appear in the candidate panel alongside the roster live streams from
   * /api/streams/live, and stay selectable even after the periodic refresh
   * (which only knows about roster channels).
   */
  externalCandidates?: ExternalCollaboratorCandidate[];
  /** Event roster + suggested collaborator candidates resolved server-side. */
  extraCandidates?: LiveCandidate[];
  /** Pre-built `?mv=` selection to mount immediately (desktop only). */
  initialActivation?: SelectedItem[] | null;
  eventExternalCandidates?: ExternalCollaboratorCandidate[];
  eventExtraCandidates?: LiveCandidate[];
  inferredExtraCandidates?: LiveCandidate[];
}) {
  const update = useCollaboratorRefresh();
  const snapshot = update?.snapshot;
  const ended = update?.ended;
  const mergedExtras = useMemo(() => {
    if (!snapshot && !ended) return extraCandidates;
    const refreshed = ended ? [] : snapshot?.live.flatMap(c => c.kind === 'roster' ? [c.candidate] : []) ?? [];
    const inferred = !ended && snapshot && !snapshot.isClassified ? inferredExtraCandidates : [];
    return [...new Map([...eventExtraCandidates, ...inferred, ...refreshed].map(c => [c.id, c])).values()];
  }, [snapshot, ended, extraCandidates, eventExtraCandidates, inferredExtraCandidates]);
  const mergedExternal = useMemo(() => {
    if (!snapshot && !ended) return externalCandidates;
    return [...new Map([...eventExternalCandidates, ...(ended ? [] : snapshot?.external ?? [])].map(c => [c.streamId, c])).values()];
  }, [snapshot, ended, externalCandidates, eventExternalCandidates]);
  return (
    <MultiViewSurface
      primary={primary}
      externalCandidates={mergedExternal}
      extraCandidates={mergedExtras}
      initialActivation={initialActivation}
    >
      {({
        isActive,
        autoPlay,
        muted,
        muteEpoch,
        covered,
        enableKeyboard,
        onMutedChange,
        onAutoplaySettled,
      }) => (
        <Player
          // Keyed per video so a client-side watch→watch navigation
          // remounts the player: the rejoin budget, reload nonce and
          // forced-autoplay state are per-mount and must not leak from
          // the previous stream onto this one.
          key={`${primary.platform}:${primary.videoId}`}
          platform={primary.platform}
          videoId={primary.videoId}
          channelHandle={primary.channelHandle}
          // A normal watch page stays in the platform's native pre-play
          // state. Activating multi-view is the explicit request to start
          // every mounted stream, including this primary tile.
          autoPlay={autoPlay}
          muted={muted}
          muteEpoch={muteEpoch}
          onMutedChange={isActive ? onMutedChange : undefined}
          onAutoplaySettled={onAutoplaySettled}
          covered={covered}
          enableKeyboard={enableKeyboard}
          trackPlayback
          isEnded={primary.status === 'ended'}
          status={primary.status}
          startSeconds={primary.startSeconds ?? null}
        />
      )}
    </MultiViewSurface>
  );
}

const EMPTY_EXTERNAL: ExternalCollaboratorCandidate[] = [];
const EMPTY_EXTRA: LiveCandidate[] = [];
