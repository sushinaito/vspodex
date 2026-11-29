'use client';
import { useCollaboratorRefresh } from './_collaborator-refresh';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import { decodeMvHash } from '@/lib/multi-view-hash';
import { readUiPrefs } from '@/lib/preferences/ui-prefs';
import { isLayoutFresh, readLayout } from './_multi-view/model';
import {
  MV_ACTIVATE_EVENT,
  getLatestMultiViewState,
  subscribeMultiViewState,
  type MultiViewActivatePayload,
} from './_multi-view-signals';

export interface CollaboratorBrief {
  /** Matches `stream.id`; used as the multi-view `candidateId`. */
  streamId: string;
  inferred?: boolean;
  displayName: string;
  avatarUrl: string | null;
}

interface Props {
  /** Primary stream this banner is suggesting collaborators for. Also scopes
   *  readiness and one-visit dismissal across client-side watch navigation. */
  primaryStreamId: string;
  collaborators: CollaboratorBrief[];
  /** Event links own initial activation but still receive later suggestions. */
  allowInitialEntry?: boolean;
}

const MAX_VISIBLE_AVATARS = 3;
const AVATAR_SIZE_PX = 28;
const getServerMultiViewState = () => null;

/**
 * Inline banner that appears above the stream player when one or more of the
 * host stream's collaborators are simultaneously live. Clicking the open-CTA
 * dispatches `watch:mv-activate` with the collaborators packaged as
 * stream-kind multi-view items; `<PlayerSurface>` picks up the event and
 * pre-populates its grid.
 *
 * Behavior notes:
 * - Desktop-only (≥ 1024px). It follows the surface's availability snapshot,
 *   so the suggestion can never be a dead-end on mobile.
 * - Dismissal is session-scoped; we deliberately avoid localStorage so the
 *   nudge can resurface on subsequent visits when collaborators are live.
 *   A separate saved preference can disable suggestions altogether.
 * - Viewers can opt into automatic entry. It runs once per primary stream
 *   visit; manually leaving multi-view does not force them straight back in.
 * - In active multiview, offers unselected streams that fit remaining slots.
 *   Dismissed stream IDs stay hidden for this visit; new arrivals can surface.
 *   Adding preserves existing tiles and audio and never happens automatically.
 */
export function MultiViewSuggestBanner({ primaryStreamId, collaborators: initialCollaborators, allowInitialEntry = true }: Props) {
  const update = useCollaboratorRefresh();
  const collaborators = useMemo(() => {
    if (update?.ended) return [];
    if (!update?.snapshot) return initialCollaborators;
    const live = update.snapshot.live.map(c => ({streamId: c.streamId, displayName: c.channelDisplayName, avatarUrl: c.channelAvatarUrl}));
    const ids = new Set(live.map(c => c.streamId));
    return update.snapshot.isClassified ? live : [...live, ...initialCollaborators.filter(c => c.inferred && !ids.has(c.streamId))];
  }, [update, initialCollaborators]);
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState<{ primary: string; ids: string[] }>({ primary: primaryStreamId, ids: [] });
  const [prefs] = useState(readUiPrefs);
  const autoEnteredForRef = useRef<string | null>(null);
  const multiViewState = useSyncExternalStore(
    subscribeMultiViewState,
    getLatestMultiViewState,
    getServerMultiViewState,
  );
  const stateIsCurrent = multiViewState?.primaryStreamId === primaryStreamId;
  const multiViewAvailable = stateIsCurrent && multiViewState.isAvailable;
  const multiViewActive = stateIsCurrent && multiViewState.isActive;
  const selectedIds = new Set(stateIsCurrent
    ? multiViewState.selectedStreamIds ?? multiViewState.secondaryStreams.map((s) => s.streamId)
    : []);
  const ignoredIds = new Set(dismissed.primary === primaryStreamId ? dismissed.ids : []);
  const suggestions = collaborators.filter((c) =>
    c.streamId !== primaryStreamId && !selectedIds.has(c.streamId) && !ignoredIds.has(c.streamId));
  const freeSlots = stateIsCurrent
    ? Math.max(0, multiViewState.secondaryLimit - (multiViewState.selectedCount ?? multiViewState.secondaryCount))
    : 0;

  // Readiness belongs to this watch surface. Auto-entry remains once per visit;
  // later arrivals are offered explicitly, including after automatic entry.
  useEffect(() => {
    if (
      !allowInitialEntry
      || !prefs.autoEnterMultiView
      || !multiViewAvailable
      || multiViewActive
      || collaborators.length === 0
    ) return;
    if (autoEnteredForRef.current === primaryStreamId) return;

    autoEnteredForRef.current = primaryStreamId;
    // A shared `#mv=` board is opening; the surface applies it once its
    // lookup returns, and an activation here would replace it.
    if (decodeMvHash(window.location.hash) !== null) return;
    // The surface is reopening the viewer's own recent layout ("Reopen my
    // last layout"); an activation here would replace it.
    if (prefs.multiViewRestoreLayout) {
      const stored = readLayout(primaryStreamId);
      if (stored.selectedItems.length > 0 && isLayoutFresh(stored.savedAt)) return;
    }
    const detail: MultiViewActivatePayload = {
      items: collaborators.map((c) => ({ kind: 'stream', candidateId: c.streamId })),
    };
    window.dispatchEvent(new CustomEvent(MV_ACTIVATE_EVENT, { detail }));
  }, [
    allowInitialEntry,
    collaborators,
    multiViewActive,
    multiViewAvailable,
    prefs.autoEnterMultiView,
    prefs.multiViewRestoreLayout,
    primaryStreamId,
  ]);

  if (!multiViewAvailable) return null;
  if (!allowInitialEntry && !multiViewActive) return null;
  if (suggestions.length === 0 || freeSlots === 0) return null;
  if (!prefs.showMultiViewSuggestion) return null;
  if (prefs.autoEnterMultiView && !multiViewActive) return null;

  const visibleAvatars = suggestions.slice(0, MAX_VISIBLE_AVATARS);
  const overflowCount = suggestions.length - visibleAvatars.length;

  const handleDismiss = () => {
    setDismissed({ primary: primaryStreamId, ids: [...ignoredIds, ...suggestions.map((c) => c.streamId)] });
  };
  const handleOpen = () => {
    const detail: MultiViewActivatePayload = {
      primaryStreamId,
      mode: 'append',
      items: suggestions.slice(0, freeSlots).map((c) => ({ kind: 'stream', candidateId: c.streamId })),
    };
    window.dispatchEvent(new CustomEvent(MV_ACTIVATE_EVENT, { detail }));
  };

  return (
    <div className="ts-watch-mv-suggest" data-primary-stream-id={primaryStreamId} role="status" aria-live="polite">
      <div className="ts-watch-mv-suggest__avatars" aria-hidden>
        {visibleAvatars.map((c) => {
          const avatar = avatarAt(c.avatarUrl, AVATAR_SIZE_PX);
          if (!avatar) {
            return (
              <span
                key={c.streamId}
                className="ts-watch-mv-suggest__avatar ts-watch-mv-suggest__avatar--placeholder"
              />
            );
          }
          return (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={c.streamId}
              src={avatar}
              alt=""
              className="ts-watch-mv-suggest__avatar"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          );
        })}
        {overflowCount > 0 && (
          <span className="ts-watch-mv-suggest__avatar ts-watch-mv-suggest__avatar--more">
            +{overflowCount}
          </span>
        )}
      </div>
      <div className="ts-watch-mv-suggest__text">
        <div className="ts-watch-mv-suggest__title">
          {t('watch.multiViewSuggestTitle', { count: suggestions.length })}
        </div>
        <div className="ts-watch-mv-suggest__body">
          {t(multiViewActive ? 'watch.multiViewSuggestAddBody' : 'watch.multiViewSuggestBody', {
            count: Math.min(suggestions.length, freeSlots),
            plural: Math.min(suggestions.length, freeSlots) === 1 ? '' : 's',
          })}
        </div>
      </div>
      <div className="ts-watch-mv-suggest__actions">
        <button
          type="button"
          className="ts-watch-mv-suggest__open ts-btn ts-btn--primary"
          onClick={handleOpen}
        >
          {t(multiViewActive ? 'watch.multiViewSuggestAdd' : 'watch.multiViewSuggestYes')}
        </button>
        <button
          type="button"
          className="ts-watch-mv-suggest__dismiss ts-btn ts-btn--ghost"
          onClick={handleDismiss}
        >
          {t('watch.multiViewSuggestDismiss')}
        </button>
      </div>
    </div>
  );
}
