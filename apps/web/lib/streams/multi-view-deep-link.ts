import type { MvDeepLink, MvSelectionItem } from '@/lib/multi-view';
import type { OngoingEventMultiView, OngoingEventRosterStream } from '@/lib/events/ongoing';
import type { ExternalCollaboratorCandidate } from '@/lib/streams/multi-view-suggest';

interface MvActivation {
  /** Ordered secondary tiles to mount immediately. */
  activation: MvSelectionItem[];
  /**
   * Event roster POVs handed to the surface as a static prop.
   * `/api/streams/live` caps at the top-24 by viewers, so a smaller POV in
   * the event would otherwise never resolve into a tile.
   */
  extraCandidates: OngoingEventRosterStream[];
  /** External guests of the same event (temp watch pages). */
  externalCandidates: ExternalCollaboratorCandidate[];
}

/**
 * Validate a `?mv=` selection against what is still live in the event.
 *
 * Ids outside the event's candidate set are dropped — the stream ended, or
 * the param was hand-mangled. The page's own stream is implicit (it is the
 * primary tile), so its id only survives as a chat tile. An empty survivor
 * list returns null, which deactivates the deep link entirely.
 *
 * Pure and primary-agnostic on purpose: the roster watch page and an
 * external guest's temp watch page both host multi-view, so both resolve the
 * same link the same way. Anything less and a link whose main POV happens to
 * be a guest would silently open with no tiles at all.
 */
export function selectMvActivation(
  link: MvDeepLink,
  event: OngoingEventMultiView,
  primaryStreamId: string,
): MvActivation | null {
  const rosterIds = new Set(event.roster.map((r) => r.id));
  const externalIds = new Set(event.externals.map((x) => x.streamId));
  const survivors = link.items.filter((it) => {
    if (it.candidateId === primaryStreamId) return it.kind === 'chat';
    return rosterIds.has(it.candidateId) || externalIds.has(it.candidateId);
  });
  if (survivors.length === 0) return null;
  return {
    activation: survivors,
    extraCandidates: event.roster.filter((r) => r.id !== primaryStreamId),
    externalCandidates: event.externals.filter((x) => x.streamId !== primaryStreamId),
  };
}

/**
 * Controls initial prompting/auto-entry, not whether the banner mounts.
 * Late suggestions must remain available after event activation.
 * The watch-page "enable multi-view?" nudge is for viewers who landed on a
 * single stream. Skip it when they already arrived through the home-page
 * event picker (`?mv=`), which mounts the grid immediately — asking them
 * to enable a layout they just built is noise.
 *
 * An empty or missing activation still offers the nudge: a broken or
 * expired deep link is a plain watch page again.
 */
export function shouldOfferMultiViewSuggest(
  eventActivation: readonly MvSelectionItem[] | null | undefined,
): boolean {
  return !eventActivation || eventActivation.length === 0;
}

/**
 * Union `?mv=` event extras with suggested roster collaborator tiles.
 * First occurrence of an id wins (event extras first so a deep-link POV
 * keeps its event-query viewers/title). The page primary is never a
 * secondary extra.
 */
export function mergeWatchExtraCandidates<T extends { id: string }>(
  primaryStreamId: string,
  ...groups: readonly (readonly T[])[]
): T[] {
  const seen = new Set<string>([primaryStreamId]);
  const out: T[] = [];
  for (const group of groups) {
    for (const candidate of group) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      out.push(candidate);
    }
  }
  return out;
}
