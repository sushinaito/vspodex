'use client';

import { trackUsage } from '@/lib/usage/client';
import { useUsageExposure } from '@/lib/usage/exposure';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useI18n } from '@/components/i18n-provider';
import { Player } from '../_player';
import { useChatParent, useChatTheme, type ChatStream } from '../_chat-iframe';
import { ChatPanel } from '../_chat';
import {
  MV_ACTIVATE_EVENT,
  MV_EXIT_EVENT,
  MV_TOGGLE_EVENT,
  dispatchMultiViewState,
  clearMultiViewState,
  type MultiViewActivatePayload,
  type MultiViewSecondaryStream,
  type MultiViewState,
} from '../_multi-view-signals';
import type { ExternalCollaboratorCandidate, LiveGuestCandidate } from '@/lib/streams/multi-view-suggest';
import { useVisibleInterval } from '@/lib/client-query';
import { readUiPrefs } from '@/lib/preferences/ui-prefs';
import {
  MultiViewPicker,
  type PickerCandidate,
} from '@/components/multi-view-picker';
import { formatViewerCount } from '@/lib/utils';
import type { MvSelectionItem } from '@/lib/multi-view';
import {
  isMultiViewLinkId,
  multiViewLinkFromId,
  multiViewLinkId,
  parseMultiViewLink,
} from '@/lib/multi-view-link';
import {
  buildMultiViewShareUrl,
  decodeMvHash,
  streamToMvLink,
  type MvHashItem,
} from '@/lib/multi-view-hash';
import { copyTextWithFallback } from '@/lib/share';
import { MultiViewLayoutControls, useMultiViewHeaderHidden, usePaneBounds } from './layout-controls';
import { MultiViewLinkForm, type LinkAddResult } from './link-form';
import { usePaneDrag } from '@/components/use-pane-drag';
import { MultiViewDropHint } from '@/components/multi-view-drop-hint';
import { defaultPaneLayout, fitPaneLayout, type PaneBox, mapPaneKeys, measurePaneLayout, paneDropMode, paneStyle, reconcilePaneLayout, resetPaneSizes, resizePane, samePaneLayout, samePaneShape, splitPane, type PaneDropZone, type PaneLayout } from '@/lib/multi-view-layout';
import { MultiViewTileBar } from './tile-bar';
import {
  DESKTOP_MEDIA_QUERY,
  PRIMARY_TILE_KEY,
  REFRESH_INTERVAL_MS,
  SECONDARY_LIMIT,
  activationAutoplayKeys,
  adoptSelectedAliases,
  audioAfterMainChange,
  buildCandidatesById,
  dedupeSelection,
  externalToCandidate,
  guestCandidates,
  findLinkedCandidate,
  heroIsChatTile,
  isLayoutFresh,
  isTileMuted,
  linkToCandidate,
  mergeSelection,
  normalizeOrder,
  pendingAutoplayAfterSelection,
  playbackKeys,
  readLayout,
  resolveSecondarySlots,
  samePlayback,
  selectedKey,
  setTileMuted,
  settlePendingAutoplay,
  shouldRequestMultiViewAutoplay,
  swapInOrder,
  toggleUnmuted,
  unmuteSolo,
  writeLayout,
  type LinkVideoInfo,
  type LiveCandidate,
  type LiveResponse,
  type MultiViewPrimary,
  type ResolvedSlot,
  type SelectedItem,
} from './model';

export interface MultiViewPrimaryPlayerCtx {
  isActive: boolean;
  autoPlay: boolean;
  muted: boolean;
  /** See `Player`'s `muteEpoch`: bumped when audio follows a new main window. */
  muteEpoch: number;
  /** See `Player`'s `covered`: the docked picker is open over the board. */
  covered: boolean;
  enableKeyboard: boolean;
  onMutedChange: (muted: boolean) => void;
  onAutoplaySettled: () => void;
}

/**
 * Owns multi-view layout state and the tile grid around the primary player.
 * The watch page itself is an RSC, so communication with the toolbar button
 * uses the custom-event bus in `_multi-view-signals.ts` rather than lifted
 * React state.
 *
 * Storage: per-primary-stream layout in `localStorage` under
 * `multi-view:layout:<streamId>`. Primary always implicit; we persist the
 * full ordered list of secondary `{ kind, candidateId }` items. Stored layouts
 * are not auto-mounted on navigation, because restoring several platform
 * iframes at once can freeze the browser before the user has opted in.
 * Old entries (legacy `selectedIds: string[]`) are migrated as all-stream-kind
 * on read.
 *
 * Availability: desktop only (≥ 1024px CSS media query). On mobile the toolbar
 * button is hidden via the dispatched `isAvailable: false` state.
 */
export function MultiViewSurface({
  primary,
  externalCandidates = [],
  extraCandidates = [],
  initialActivation = null,
  children,
}: {
  primary: MultiViewPrimary;
  /**
   * External collaborator temp pages of this host (server-computed). They
   * appear in the candidate panel alongside the roster live streams from
   * /api/streams/live, and stay selectable even after the periodic refresh
   * (which only knows about roster channels).
   */
  externalCandidates?: ExternalCollaboratorCandidate[];
  /**
   * Additional roster candidates resolved server-side. Two callers: the
   * `?mv=` event deep-link path, and suggested live collaborators from the
   * watch-page banner / auto-enter. `/api/streams/live` caps at the top-24
   * by viewers, so a POV outside that cap must be handed in here or its
   * tile could never resolve. Merged into the candidate map and retained
   * when selected, same as externals.
   */
  extraCandidates?: LiveCandidate[];
  /**
   * Pre-built selection from a `?mv=` deep link, applied once per primary
   * stream as soon as the surface knows it's on desktop. The user built
   * this list by hand in the event picker, so mounting the iframes
   * immediately is the explicit opt-in the stored-layout path lacks.
   */
  initialActivation?: SelectedItem[] | null;
  children: (ctx: MultiViewPrimaryPlayerCtx) => ReactNode;
}) {
  const { t } = useI18n();
  const gridRef = useRef<HTMLDivElement>(null);
  const [candidates, setCandidates] = useState<LiveCandidate[]>([]);
  const [liveGuests, setLiveGuests] = useState<LiveGuestCandidate[]>([]);
  const [selectedItems, setSelectedItems] = useState<SelectedItem[]>([]);
  const [retained, setRetained] = useState<{ primaryId: string; items: LiveCandidate[] }>(
    () => ({ primaryId: primary.streamId, items: [] }),
  );
  const [savedItems, setSavedItems] = useState<SelectedItem[]>([]);
  const [savedOrder, setSavedOrder] = useState<string[]>([]);
  const [savedLayout, setSavedLayout] = useState<PaneLayout | null>(null);
  const [layout, setLayout] = useState<PaneLayout | null>(null);
  /**
   * Default slot order and keyboard-focus identity. `order[0]` carries the
   * main badge but receives no special size or drag behavior. Name clicks
   * exchange it with another key, and
   * a tile's position no longer depends on where it sits in the DOM.
   */
  const [order, setOrder] = useState<string[]>([PRIMARY_TILE_KEY]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [pendingAutoplayKeys, setPendingAutoplayKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [isDesktop, setIsDesktop] = useState(false);
  const layoutDirtyRef = useRef(false);
  /**
   * Bumped by every explicit board change. A `#mv=` lookup still in flight
   * compares it on return: a newer choice by the viewer wins over the
   * fragment instead of being replaced by it.
   */
  const boardEditRef = useRef(0);
  // Which tiles are audible. Declared before the layout-reset effect below,
  // which is the first thing to write it (the React-compiler lint flagged the
  // use-before-declare and refused to preserve every useCallback touching it).
  const [unmutedKeys, setUnmutedKeys] = useState<Set<string>>(() => unmuteSolo(PRIMARY_TILE_KEY));
  /** Labels the YouTube embed reported for pasted-link tiles, by candidate ID. */
  const [linkInfo, setLinkInfo] = useState<Record<string, LinkVideoInfo>>({});

  /**
   * "Reopen my last layout" (settings) is decided once per visit, when the
   * stored layout is read; see the restore effect below.
   */
  const restorePendingRef = useRef(false);
  const appliedHashRef = useRef<string | null>(null);

  // Read the saved layout, but do not immediately mount it. Multi-view can
  // include multiple autoplay players/chats; loading them on route entry is the
  // freeze path this component is designed to avoid, unless the viewer opted
  // into reopening a recent layout on the settings page.
  useEffect(() => {
    const stored = readLayout(primary.streamId);
    const hasHashMv =
      typeof window !== 'undefined' && decodeMvHash(window.location.hash) !== null;
    restorePendingRef.current = !hasHashMv && readUiPrefs().multiViewRestoreLayout
      && isLayoutFresh(stored.savedAt) && stored.selectedItems.length > 0;
    appliedHashRef.current = null;
    setSavedItems(stored.selectedItems.slice(0, SECONDARY_LIMIT));
    setSelectedItems([]);
    setCandidates([]);
    setRetained({ primaryId: primary.streamId, items: [] });
    layoutDirtyRef.current = false;
    setSavedOrder(stored.order ?? []);
    setSavedLayout(stored.layout ?? null);
    setLayout(null);
    setOrder([PRIMARY_TILE_KEY]);
    setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
    setPendingAutoplayKeys(new Set());
  }, [primary.streamId]);

  // Persist layout after explicit user edits. Initial route hydration must not
  // delete the saved layout just because we intentionally start inactive.
  useEffect(() => {
    if (!layoutDirtyRef.current) return;
    // An untouched layout stays unsaved so it refits to the next board size.
    writeLayout(primary.streamId, { selectedItems, order, ...(layout ? { layout: reconcilePaneLayout(layout, normalizeOrder(order, selectedItems)) } : {}) });
  }, [primary.streamId, selectedItems, order, layout]);

  // Track desktop breakpoint.
  useEffect(() => {
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = (e: MediaQueryListEvent | MediaQueryList) => setIsDesktop(e.matches);
    onChange(mql);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Fetch candidates while panel is open or any secondary tiles are mounted.
  // Skip fetching when there's nothing to do — saves needless DB hits.
  // Pasted-link tiles are rebuilt from their IDs and never need the API, so
  // a board made only of links does not poll.
  const needCandidates = panelOpen || selectedItems.some((item) => !isMultiViewLinkId(item.candidateId));
  // useVisibleInterval (lib/client-query) owns the mechanics: immediate first
  // fetch, hidden-tab skipping, focus catch-up, no-overlap scheduling.
  useVisibleInterval(
    async (signal) => {
      // Guests on other members' streams are only offered in the picker, so
      // they are requested only while it is open. A selected guest stays
      // resolvable after it closes through the same retention as top-24 rows.
      // Both requests stay inside this promise: useVisibleInterval starts the
      // next cycle only after it settles, so an older guest response can never
      // land after a newer one. Each fails independently.
      const guests = async () => {
        if (!panelOpen) return;
        try {
          const res = await fetch('/api/streams/live-guests', { cache: 'no-store', signal });
          if (!res.ok) return;
          const json = (await res.json()) as { items?: LiveGuestCandidate[] };
          if (!signal.aborted && Array.isArray(json.items)) setLiveGuests(json.items);
        } catch {
          // network blip or abort; the next interval retries
        }
      };
      const roster = async () => {
        try {
          const res = await fetch('/api/streams/live', { cache: 'no-store', signal });
          if (!res.ok) return;
          const json = (await res.json()) as LiveResponse;
          // Closing the panel or swapping the primary tears the loop down
          // mid-flight; don't let the old response overwrite the candidate list.
          if (signal.aborted) return;
          // Filter out the primary itself — it's already in tile 0.
          const filtered = json.items.filter((it) => it.id !== primary.streamId);
          setCandidates(filtered);
        } catch {
          // network blip or abort; the next interval retries
        }
      };
      await Promise.all([roster(), guests()]);
    },
    REFRESH_INTERVAL_MS,
    // Opening the panel restarts the loop so guests load immediately.
    { enabled: needCandidates && isDesktop, resetKey: `${primary.streamId}:${panelOpen}` },
  );

  // Keyed by IDs, not the prop array: retention compares candidates by
  // identity, so rebuilding these objects on every parent render would churn.
  const ownGuestIds = externalCandidates.map((g) => g.streamId).join(',');
  const guestLiveCandidates = useMemo(
    () => guestCandidates(liveGuests, primary.streamId, ownGuestIds ? ownGuestIds.split(',') : []),
    [liveGuests, primary.streamId, ownGuestIds],
  );

  // Server-prop externals → LiveCandidate shape, memoized so identity-stable
  // even though the prop is a fresh array on each parent render.
  const externalLiveCandidates = useMemo<LiveCandidate[]>(
    () => externalCandidates.map(externalToCandidate),
    [externalCandidates],
  );

  // Pasted links need no lookup: each tile ID encodes its embed, so selected
  // and saved link tiles are rebuilt from their IDs (plus any label the
  // player has reported). Unselected links simply drop out of the list.
  const linkCandidates = useMemo<LiveCandidate[]>(() => {
    const ids = new Set(
      [...selectedItems, ...savedItems].map((item) => item.candidateId).filter(isMultiViewLinkId),
    );
    return [...ids].flatMap((id) => linkToCandidate(id, linkInfo[id]) ?? []);
  }, [selectedItems, savedItems, linkInfo]);

  // Materialize the slot list (selected items in order, paired with their
  // resolved candidate). Skip selections whose candidate isn't loaded yet.
  // External candidates win over a roster duplicate (same UUID can't happen
  // across tables anyway — different sequence — but the order makes the
  // primary-first invariant explicit).
  const candidatesById = useMemo(
    () =>
      buildCandidatesById(primary,
        [...(retained.primaryId === primary.streamId ? retained.items : []), ...extraCandidates, ...linkCandidates],
        // Guests from other hosts can advance a selected guest to its restarted
        // broadcast, but only one they supplied; this host's guests win.
        candidates, externalLiveCandidates, guestLiveCandidates),
    [candidates, guestLiveCandidates, externalLiveCandidates, extraCandidates, linkCandidates, primary, retained],
  );

  const isAvailable = isDesktop;
  useUsageExposure('multiview', isAvailable && candidatesById.size > 1);

  // Listen for the toolbar's toggle event.
  useEffect(() => {
    const handler = () => {
      if (!isAvailable) return;
      setPanelOpen((prev) => !prev);
    };
    window.addEventListener(MV_TOGGLE_EVENT, handler);
    return () => window.removeEventListener(MV_TOGGLE_EVENT, handler);
  }, [isAvailable]);

  // The header layout switch leaves multi-view by pausing it. The tiles become
  // the saved layout the picker's "load previous" restores, and the dirty flag
  // is dropped so the persist effect below keeps the stored layout instead of
  // overwriting it with the now-empty selection.
  useEffect(() => {
    const handler = () => {
      if (selectedItems.length === 0) return;
      layoutDirtyRef.current = false;
      boardEditRef.current += 1;
      setSavedItems(selectedItems);
      setSavedOrder(order);
      setSavedLayout(layout ? reconcilePaneLayout(layout, normalizeOrder(order, selectedItems)) : null);
      setSelectedItems([]);
      setOrder([PRIMARY_TILE_KEY]);
      setLayout(null);
      setPanelOpen(false);
      setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
      setPendingAutoplayKeys(new Set());
    };
    window.addEventListener(MV_EXIT_EVENT, handler);
    return () => window.removeEventListener(MV_EXIT_EVENT, handler);
  }, [selectedItems, order, layout]);

  // Initial activation replaces the selection; late suggestions append without
  // resetting existing players, visual order, or per-stream audio.
  useEffect(() => {
    const handler = (e: Event) => {
      if (!isAvailable) return;
      const detail = (e as CustomEvent<MultiViewActivatePayload>).detail;
      if (detail?.primaryStreamId && detail.primaryStreamId !== primary.streamId) return;
      const items = detail?.items ?? [];
      if (items.length === 0) return;
      if (detail.mode === 'append') {
        const incoming = adoptSelectedAliases(items.filter(item => item.candidateId !== primary.streamId), selectedItems, candidatesById);
        const additions = dedupeSelection([...selectedItems, ...incoming], candidatesById)
          .slice(selectedItems.length, SECONDARY_LIMIT);
        if (additions.length === 0) return;
        layoutDirtyRef.current = true;
        boardEditRef.current += 1;
        setSavedItems([]);
        setSelectedItems([...selectedItems, ...additions]);
        setOrder((prev) => [...prev, ...additions.map(selectedKey)]);
        setPendingAutoplayKeys((prev) => new Set([...prev, ...activationAutoplayKeys(additions)]));
        return;
      }
      const slice = dedupeSelection(adoptSelectedAliases(items, [], candidatesById), candidatesById).slice(0, SECONDARY_LIMIT);
      layoutDirtyRef.current = true;
      boardEditRef.current += 1;
      setSavedItems([]);
      setSelectedItems(slice);
      setPanelOpen(false);
      setOrder([PRIMARY_TILE_KEY, ...slice.map(selectedKey)]);
      setLayout(null);
      setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
      setPendingAutoplayKeys(activationAutoplayKeys(slice));
    };
    window.addEventListener(MV_ACTIVATE_EVENT, handler);
    return () => window.removeEventListener(MV_ACTIVATE_EVENT, handler);
  }, [isAvailable, primary.streamId, selectedItems, candidatesById]);

  // Apply a `?mv=` deep-link selection (the home-page event picker) once per
  // primary stream, as soon as the desktop check has passed. Runs through the
  // same path as the banner activate: retain selected payloads and mark
  // the layout dirty so it persists. On
  // mobile the effect never fires — the param is silently ignored, matching
  // multi-view being desktop-only everywhere else.
  const appliedActivationForRef = useRef<string | null>(null);
  const candidatesByIdRef = useRef(candidatesById);
  useEffect(() => {
    candidatesByIdRef.current = candidatesById;
  }, [candidatesById]);
  useEffect(() => {
    if (!isDesktop) return;
    if (!initialActivation || initialActivation.length === 0) return;
    if (appliedActivationForRef.current === primary.streamId) return;
    appliedActivationForRef.current = primary.streamId;
    const slice = dedupeSelection(adoptSelectedAliases(initialActivation, [], candidatesById), candidatesById).slice(0, SECONDARY_LIMIT);
    layoutDirtyRef.current = true;
    setSavedItems([]);
    setSelectedItems(slice);
    setPanelOpen(false);
    setOrder([PRIMARY_TILE_KEY, ...slice.map(selectedKey)]);
    setLayout(null);
    setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
    setPendingAutoplayKeys(activationAutoplayKeys(slice));
  }, [isDesktop, initialActivation, primary.streamId, candidatesById]);

  // Apply a client-only `#mv=` ad-hoc shareable board hash on desktop.
  // Fragment-only so arbitrary viewer boards never fragment CDN caches or
  // trigger server renders; all tiles boot muted (autoplay-safe) and the
  // picker starts closed so Twitch visibility checks pass immediately.
  // A shared board is shown, never saved: it does not replace the viewer's
  // own saved layout until they edit it.
  useEffect(() => {
    if (!isDesktop) return;
    if (initialActivation && initialActivation.length > 0) return;
    // In-flight attempt of this effect run. `appliedHashRef` is set only once
    // an attempt finishes, so one cancelled by cleanup (leaving desktop,
    // a primary change) is retried by the next run.
    let active: { controller: AbortController; hashKey: string } | null = null;

    const applyFromHash = async () => {
      const rawHash = window.location.hash;
      const hashKey = `${primary.streamId}|${rawHash}`;
      // A lookup belongs to the fragment it started for. Cancel it as soon as
      // the URL names anything else, before the checks below can return: Back
      // to an already-applied board, a cleared fragment or a malformed one
      // must not leave it to land later.
      if (active && active.hashKey !== hashKey) {
        active.controller.abort();
        active = null;
      }
      if (!rawHash) return;
      if (appliedHashRef.current === hashKey) return;
      if (active && !active.controller.signal.aborted) return;
      const hashItems = decodeMvHash(rawHash);
      if (!hashItems || hashItems.length === 0) return;

      const controller = new AbortController();
      active = { controller, hashKey };
      const editAtStart = boardEditRef.current;

      const currentMap = candidatesByIdRef.current;
      const needsLookup = hashItems.some(
        (item) => !findLinkedCandidate(item.link, currentMap.values()),
      );
      let fetched: LiveCandidate[] = [];
      if (needsLookup) {
        try {
          // No `cache: 'no-store'`: browsers send `Cache-Control: no-cache`
          // with it, which makes the Worker response cache bypass the read.
          // That cache has no policy for `/api/streams/live` yet, so today
          // this reaches the origin; it shares the 30s entry once PR #1670
          // adds one to `cloudflare/response-cache.mjs`.
          const res = await fetch('/api/streams/live', {
            signal: controller.signal,
          });
          if (res.ok) {
            const json = (await res.json()) as LiveResponse;
            if (Array.isArray(json.items)) fetched = json.items;
          }
        } catch {
          // Offline, aborted, or non-roster link — fall back to direct link tiles.
        }
      }
      if (controller.signal.aborted) return;
      active = null;
      // The fragment can also change without a hashchange (replaceState);
      // commit only for the one the URL still names.
      if (window.location.hash !== rawHash) return;
      appliedHashRef.current = hashKey;
      // The viewer changed the board while the lookup ran; theirs is newer.
      if (boardEditRef.current !== editAtStart) return;

      const lookupMap = new Map<string, LiveCandidate>(currentMap);
      for (const item of fetched) {
        if (item.id !== primary.streamId) lookupMap.set(item.id, item);
      }

      const resolved: SelectedItem[] = [];
      for (const item of hashItems) {
        const match = findLinkedCandidate(item.link, lookupMap.values());
        if (match?.id === primary.streamId) {
          if (item.kind === 'chat') {
            resolved.push({ kind: 'chat', candidateId: primary.streamId });
          }
          continue;
        }
        if (match) {
          resolved.push({ kind: item.kind, candidateId: match.id });
          continue;
        }
        const linkId = multiViewLinkId(item.link);
        const linkCandidate = linkToCandidate(linkId);
        if (!linkCandidate) continue;
        lookupMap.set(linkId, linkCandidate);
        resolved.push({ kind: item.kind, candidateId: linkId });
      }

      const slice = dedupeSelection(resolved, lookupMap).slice(0, SECONDARY_LIMIT);
      if (slice.length === 0) return;
      if (fetched.length > 0) {
        setCandidates(fetched.filter((it) => it.id !== primary.streamId));
      }
      // Clear before committing so the persist effect keeps the saved layout;
      // an earlier edit on this page would otherwise write this board over it.
      layoutDirtyRef.current = false;
      setSelectedItems(slice);
      setPanelOpen(false);
      setOrder([PRIMARY_TILE_KEY, ...slice.map(selectedKey)]);
      setLayout(null);
      // Muted boot guarantees every stream tile satisfies browser autoplay
      // policy on shared-link entry without blasting multiple audio tracks.
      setUnmutedKeys(new Set());
      setPendingAutoplayKeys(activationAutoplayKeys(slice));
    };

    void applyFromHash();
    const onHashChange = () => {
      void applyFromHash();
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      active?.controller.abort();
      window.removeEventListener('hashchange', onHashChange);
    };
  }, [isDesktop, initialActivation, primary.streamId]);

  // Top-24 discovery is not authoritative end evidence. Keep the active or
  // paused selection resolvable across ranking changes, bounded by the existing
  // tile limit. Clear/replacement/primary changes release retained payloads.
  useEffect(() => {
    const ids = [...new Set([...selectedItems, ...savedItems].map((item) => item.candidateId))]
      .slice(0, SECONDARY_LIMIT);
    const items = ids.flatMap((id) => {
      const candidate = id === primary.streamId ? undefined : candidatesById.get(id);
      return candidate ? [candidate] : [];
    });
    setRetained((previous) => previous.primaryId === primary.streamId
      && previous.items.length === items.length
      && items.every((item, index) => item === previous.items[index])
      ? previous : { primaryId: primary.streamId, items });
  }, [selectedItems, savedItems, candidatesById, primary.streamId]);

  // An unresolved selection may become an alias after a refresh. Normalize
  // it then as well as at every input boundary, retaining the first tile key.
  useEffect(() => {
    setSelectedItems(previous => {
      const unique = dedupeSelection(previous, candidatesById);
      return unique.length === previous.length ? previous : unique;
    });
  }, [candidatesById]);

  // Flat candidate list rendered by the picker panel. Roster items come from
  // the periodic API fetch; externals, event-deep-link extras, and suggested
  // collaborators are merged in from server props. One row per playback:
  // selected rows come first, so a pasted link keeps its row after the
  // roster discovers the same channel.
  const panelCandidates = useMemo<LiveCandidate[]>(() => {
    const seen = new Set<string>();
    const out: LiveCandidate[] = [];
    for (const c of [...selectedItems.flatMap(item => candidatesById.get(item.candidateId) ?? []),
      ...candidates, ...externalLiveCandidates, ...extraCandidates, ...guestLiveCandidates]) {
      const keys = playbackKeys(c);
      if (c.id === primary.streamId || keys.some((key) => seen.has(key))) continue;
      keys.forEach((key) => seen.add(key));
      out.push(c);
    }
    return out;
  }, [candidates, externalLiveCandidates, extraCandidates, guestLiveCandidates, primary.streamId, selectedItems, candidatesById]);

  /**
   * The picker shows one row per playback source and matches board cells and
   * toggles by that row's ID. A selection can still name the source through
   * an alias (a pasted link restored before discovery found its roster row),
   * so selection IDs become row IDs going into the picker and map back to the
   * selected item coming out. Selected keys are never renamed, so mounted
   * players keep their state.
   */
  const rowIdOf = useCallback((candidateId: string): string => {
    if (candidateId === primary.streamId || panelCandidates.some((c) => c.id === candidateId)) return candidateId;
    const candidate = candidatesById.get(candidateId);
    return (candidate && panelCandidates.find((c) => samePlayback(c, candidate))?.id) ?? candidateId;
  }, [primary.streamId, panelCandidates, candidatesById]);
  const fromPickerItem = useCallback((item: MvSelectionItem): MvSelectionItem =>
    selectedItems.find((s) => s.kind === item.kind && rowIdOf(s.candidateId) === item.candidateId) ?? item,
  [selectedItems, rowIdOf]);

  const secondarySlots = useMemo<ResolvedSlot[]>(
    () => resolveSecondarySlots(selectedItems, candidatesById),
    [selectedItems, candidatesById],
  );

  // Mounted tiles, not merely selected IDs: an activate payload can name a
  // stream that is still missing from the live-API snapshot. Treating that
  // as active hid the suggest banner and skipped auto-enter recovery.
  const isActive = secondarySlots.length > 0;
  useEffect(() => {
    if (secondarySlots.some(slot => slot.item.kind !== 'chat')) trackUsage('multiview', 'attempted');
  }, [secondarySlots]);

  // The chat sidebar (`<Chat>`) reads this list to expose stream-kind
  // secondaries as switchable tabs. Chat-kind tiles render their own iframe
  // in the grid and intentionally don't appear in the sidebar tabs to avoid
  // showing the same chat in two places at once.
  const secondaryStreams = useMemo<MultiViewSecondaryStream[]>(
    () =>
      secondarySlots
        .filter((s) => s.item.kind === 'stream')
        .map((s) => ({
          streamId: s.candidate.id,
          platform: s.candidate.platform,
          videoId: s.candidate.platformVideoId,
          channelHandle: s.candidate.channel.platformHandle,
          channelDisplayName: s.candidate.channel.displayName,
        })),
    [secondarySlots],
  );

  const tileCount = secondarySlots.length + 1;


  // Availability belongs to this mounted surface, not just its stream ID.
  // Leaving and revisiting the same stream must not auto-activate against the
  // previous surface's snapshot before our event listener is installed.
  useEffect(() => {
    return () => clearMultiViewState(primary.streamId);
  }, [primary.streamId]);

  // Dispatch state for `<WatchQuickActions>` and `<Chat>`.
  useEffect(() => {
    const state: MultiViewState = {
      primaryStreamId: primary.streamId,
      isAvailable,
      isActive,
      panelOpen,
      secondaryCount: secondarySlots.length,
      selectedCount: selectedItems.length,
      selectedStreamIds: [...new Set(selectedItems.filter(item => item.kind === 'stream').flatMap(item => {
        const selected = candidatesById.get(item.candidateId);
        return [item.candidateId, ...[...candidatesById.values()]
          .filter(candidate => selected && samePlayback(candidate, selected))
          .map(candidate => candidate.id)];
      }))],
      secondaryLimit: SECONDARY_LIMIT,
      secondaryStreams,
    };
    dispatchMultiViewState(state);
  }, [isAvailable, isActive, panelOpen, primary.streamId, secondarySlots.length, secondaryStreams, selectedItems, candidatesById]);

  const markLayoutDirty = useCallback(() => {
    layoutDirtyRef.current = true;
    boardEditRef.current += 1;
    setSavedItems([]);
  }, []);

  const settleAutoplayKey = useCallback((key: string) => {
    setPendingAutoplayKeys((prev) => settlePendingAutoplay(prev, key));
  }, []);

  /** Promote = exchange with whatever holds the hero slot. */
  const promoteTile = useCallback((key: string) => {
    layoutDirtyRef.current = true;
    boardEditRef.current += 1;
    setOrder((prev) => swapInOrder(prev, prev[0] ?? PRIMARY_TILE_KEY, key));
    setLayout(prev => prev ? mapPaneKeys(prev, k => k === key ? order[0]! : k === order[0] ? key : k) : null);
  }, [order]);

  const toggleMuteKey = useCallback((key: string) => {
    setUnmutedKeys((prev) => toggleUnmuted(prev, key));
  }, []);

  const setKeyMuted = useCallback((key: string, muted: boolean) => {
    setUnmutedKeys((prev) => setTileMuted(prev, key, muted));
  }, []);

  const removeSlot = useCallback((target: SelectedItem) => {
    markLayoutDirty();
    settleAutoplayKey(selectedKey(target));
    setSelectedItems((prev) =>
      prev.filter((it) => !(it.kind === target.kind && it.candidateId === target.candidateId)),
    );
  }, [markLayoutDirty, settleAutoplayKey]);

  const clearAll = useCallback(() => {
    markLayoutDirty();
    setSelectedItems([]);
    setSavedItems([]);
    setSavedOrder([]);
    setOrder([PRIMARY_TILE_KEY]);
    setLayout(null);
    setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
    setPendingAutoplayKeys(new Set());
  }, [markLayoutDirty]);

  const restoreSavedLayout = useCallback(() => {
    if (savedItems.length === 0) return;
    layoutDirtyRef.current = true;
    boardEditRef.current += 1;
    const adopted = adoptSelectedAliases(savedItems, [], candidatesById);
    const renamed = new Map(savedItems.map((item, i) => [selectedKey(item), selectedKey(adopted[i]!)]));
    const items = dedupeSelection(adopted, candidatesById).slice(0, SECONDARY_LIMIT);
    setSelectedItems(items);
    setSavedItems([]);
    setOrder(normalizeOrder(savedOrder.map((key) => renamed.get(key) ?? key), items));
    // A renamed alias would leave a stale key in the saved split tree; start
    // that (rare) layout from the default geometry instead.
    setLayout([...renamed].some(([from, to]) => from !== to) ? null : savedLayout);
    setSavedOrder([]);
    setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
    setPendingAutoplayKeys(activationAutoplayKeys(items));
  }, [savedItems, savedOrder, savedLayout, candidatesById]);


  // Keep the slot order in step with the selection: drop tiles that are
  // gone, append newly added ones. The hero falls back to whatever ends up
  // in slot 0, which `normalizeOrder` guarantees exists.
  useEffect(() => {
    setOrder((prev) => {
      const next = normalizeOrder(prev, selectedItems);
      const same = next.length === prev.length && next.every((k, i) => k === prev[i]);
      return same ? prev : next;
    });
  }, [selectedItems]);

  // Reopen the layout this visit decided on, as if the viewer had pressed the
  // picker's restore button, once the desktop check passes. A `?mv=` deep
  // link or any activation that already filled the board wins; either way the
  // decision is spent, so leaving multi-view never brings the layout back.
  // Declared after the order sync above on purpose: in the commit that fires
  // this, that effect still sees the old (empty) selection and would
  // otherwise collapse the restored order.
  useEffect(() => {
    if (!restorePendingRef.current || !isDesktop || savedItems.length === 0) return;
    restorePendingRef.current = false;
    if (selectedItems.length > 0 || (initialActivation?.length ?? 0) > 0) return;
    restoreSavedLayout();
  }, [isDesktop, savedItems.length, selectedItems.length, initialActivation, restoreSavedLayout]);

  const visibleOrder = useMemo(() => normalizeOrder(order, secondarySlots.map(slot => slot.item)), [order, secondarySlots]);
  const resolvedHero = visibleOrder[0] ?? PRIMARY_TILE_KEY;
  const bounds = usePaneBounds(gridRef);
  const paneBox = useMemo<PaneBox>(() => ({ width: bounds.width, height: bounds.height,
    isChat: (key) => key.startsWith('chat:'), main: resolvedHero }), [bounds.width, bounds.height, resolvedHero]);
  const reconciledLayout = useMemo(() => reconcilePaneLayout(layout, visibleOrder, paneBox), [layout, visibleOrder, paneBox]);
  const currentLayout = useMemo(() => fitPaneLayout(reconciledLayout, bounds.width, bounds.height), [reconciledLayout, bounds.width, bounds.height]);
  // Reset controls appear only once there is something to reset. Compared
  // before viewport fitting, which can nudge ratios the viewer never moved.
  const canResetSizes = !samePaneLayout(reconciledLayout, resetPaneSizes(reconciledLayout, paneBox));
  const canResetLayout = layout !== null && !samePaneShape(reconciledLayout, defaultPaneLayout(visibleOrder, paneBox));
  const geometry = useMemo(() => measurePaneLayout(currentLayout), [currentLayout]);
  const resetLayout = () => { markLayoutDirty(); setLayout(null); };
  const moveToSplit = useCallback((source: string, target: string, edge: PaneDropZone) => {
    markLayoutDirty();
    setLayout(splitPane(currentLayout, source, target, edge));
  }, [markLayoutDirty, currentLayout]);

  // Audio belongs to stream keys. Moving the hero only changes geometry;
  // keep mute choices and the mounted players' volume levels intact — unless
  // the viewer opted into "audio follows main" (settings page). Then every
  // change of main, however it happened (tile bar, picker, a restored layout,
  // the main window closing), leaves only the new main audible. Adjusted
  // during render so the players never receive the stale mute state. The
  // preference is read at the change, so a settings edit applies to the next
  // one without a reload.
  const [audioMain, setAudioMain] = useState(resolvedHero);
  const [muteEpoch, setMuteEpoch] = useState(0);
  if (audioMain !== resolvedHero) {
    setAudioMain(resolvedHero);
    if (isActive) {
      const next = audioAfterMainChange(unmutedKeys, resolvedHero, readUiPrefs().multiViewAudioFollowsMain);
      if (next !== unmutedKeys) {
        setUnmutedKeys(next);
        // Native embed controls change mute without telling us, so a tile
        // whose `muted` prop is unchanged could stay audible. Re-send every
        // tile's intended state.
        setMuteEpoch((epoch) => epoch + 1);
      }
    }
  }

  const closePanel = useCallback(() => setPanelOpen(false), []);

  /**
   * The picker speaks one flat slot list; the surface keeps the primary
   * implicit (`PRIMARY_TILE_KEY` in `order`, absent from `selectedItems`)
   * because a deep link and the stored layout both encode only secondaries.
   * These two adapters are the whole difference.
   */
  const pickerTiles = useMemo<MvSelectionItem[]>(
    () =>
      order
        .map((key): MvSelectionItem | null => {
          if (key === PRIMARY_TILE_KEY) {
            return { kind: 'stream', candidateId: primary.streamId };
          }
          const at = key.indexOf(':');
          const kind = key.slice(0, at) === 'chat' ? ('chat' as const) : ('stream' as const);
          const candidateId = key.slice(at + 1);
          return candidatesById.has(candidateId) ? { kind, candidateId: rowIdOf(candidateId) } : null;
        })
        .filter((t): t is MvSelectionItem => t !== null),
    [order, primary.streamId, candidatesById, rowIdOf],
  );

  const applyPickerTiles = useCallback(
    (next: MvSelectionItem[]) => {
      layoutDirtyRef.current = true;
      boardEditRef.current += 1;
      setSavedItems([]);
      const isPrimaryTile = (t: MvSelectionItem) =>
        t.kind === 'stream' && t.candidateId === primary.streamId;
      const tiles = adoptSelectedAliases(next.map(fromPickerItem), selectedItems, candidatesById);
      const chosen = tiles.filter((t) => !isPrimaryTile(t));
      // A selection whose candidate has not loaded yet is invisible to the
      // picker; keep it rather than letting a slow fetch delete a tile.
      const pending = selectedItems.filter((it) => !candidatesById.has(it.candidateId));
      // Capped centrally: the picker's own budget cannot see `pending`, so
      // the two together can overshoot SECONDARY_LIMIT without this.
      const items = dedupeSelection(mergeSelection(chosen, pending), candidatesById);
      if (selectedItems.length === 0 && items.length > 0) setUnmutedKeys(unmuteSolo(PRIMARY_TILE_KEY));
      setPendingAutoplayKeys((prev) =>
        pendingAutoplayAfterSelection(prev, selectedItems, items),
      );
      setSelectedItems(items);
      const nextOrder = normalizeOrder(tiles.map(t => isPrimaryTile(t) ? PRIMARY_TILE_KEY : selectedKey(t)), items);
      setOrder(nextOrder);
      setLayout(prev => {
        if (!prev) return null;
        // A name click promotes by swapping keys; selection edits keep groups.
        const before = order.filter(key => nextOrder.includes(key));
        const after = nextOrder.filter(key => order.includes(key));
        return mapPaneKeys(prev, key => after[before.indexOf(key)] ?? key);
      });
    },
    [primary.streamId, selectedItems, candidatesById, order, fromPickerItem],
  );

  /**
   * Add a pasted YouTube/Twitch link as a screen tile. A link to a stream we
   * already list resolves to that candidate, so it keeps its real avatar,
   * viewer count and chat, and cannot duplicate an open tile.
   */
  const addLink = useCallback((input: string): LinkAddResult => {
    const parsed = parseMultiViewLink(input);
    if (!parsed.ok) return parsed.reason;
    const match = findLinkedCandidate(parsed.link, candidatesById.values());
    if (match?.id === primary.streamId) return 'primary';
    const candidateId = match?.id ?? multiViewLinkId(parsed.link);
    const candidate = match ?? linkToCandidate(candidateId);
    if (!candidate) return 'invalid';
    // Compare playback, not IDs: a pasted Twitch channel stays one tile when
    // the roster later lists the same channel under a broadcast ID.
    if (selectedItems.some((item) => {
      if (item.kind !== 'stream') return false;
      const selected = candidatesById.get(item.candidateId);
      return item.candidateId === candidateId || (!!selected && samePlayback(selected, candidate));
    })) {
      return 'duplicate';
    }
    if (selectedItems.length >= SECONDARY_LIMIT) return 'full';
    applyPickerTiles([...pickerTiles, { kind: 'stream', candidateId }]);
    return 'added';
  }, [candidatesById, primary.streamId, selectedItems, pickerTiles, applyPickerTiles]);

  const recordLinkInfo = useCallback((id: string, info: LinkVideoInfo) => {
    setLinkInfo((prev) => {
      const old = prev[id];
      const next: LinkVideoInfo = {
        title: info.title ?? old?.title ?? null,
        author: info.author ?? old?.author ?? null,
        isLive: info.isLive ?? old?.isLive ?? null,
      };
      return old && old.title === next.title && old.author === next.author && old.isLive === next.isLive
        ? prev : { ...prev, [id]: next };
    });
  }, []);

  const pickerCandidates = useMemo<PickerCandidate[]>(() => {
    const primaryCandidate = candidatesById.get(primary.streamId);
    const head: PickerCandidate = {
      id: primary.streamId,
      displayName: primary.channelDisplayName,
      avatarUrl: primaryCandidate?.channel.avatarUrl ?? null,
      title: primaryCandidate?.title ?? primary.channelDisplayName,
      thumbnailUrl: primary.thumbnailUrl,
      concurrentViewers: null,
      isExternal: false,
      isCurrent: true,
      chatAvailable: primary.platform !== 'twitch' || !!primary.channelHandle,
    };
    return [
      head,
      ...panelCandidates.map((c) => ({
        id: c.id,
        displayName: c.channel.displayName,
        avatarUrl: c.channel.avatarUrl,
        title: c.title,
        thumbnailUrl: c.thumbnailUrl,
        concurrentViewers: c.concurrentViewers,
        isExternal: c.channel.slug === '' && !c.isLink,
        isLink: c.isLink === true,
        ...(c.guestOf ? { guestOf: c.guestOf } : {}),
        chatAvailable: c.platform !== 'twitch' || !!c.channel.platformHandle,
      })),
    ];
  }, [panelCandidates, candidatesById, primary]);

  // If the viewport drops below the desktop breakpoint while the panel is
  // open, the panel hides itself via the conditional render but `panelOpen`
  // stays `true` — so a subsequent resize back to desktop pops the panel
  // open uninvited. Reset the state when availability flips off.
  useEffect(() => {
    if (!isDesktop && panelOpen) setPanelOpen(false);
  }, [isDesktop, panelOpen]);

  /**
   * Render order, deliberately NOT the visual order. React repositions keyed
   * children with `insertBefore`, and re-inserting an `<iframe>` reloads the
   * embed — so a tile that changes slots must not change its place in the
   * DOM. Keys only ever get appended here (and dropped when their tile goes
   * away), which is exactly the shape React reconciles without moving nodes.
   * Position is applied separately, via the flattened pane geometry.
   */
  const mountOrderRef = useRef<string[]>([]);
  const stableSlots = useMemo(() => {
    const byKey = new Map(secondarySlots.map((slot) => [selectedKey(slot.item), slot]));
    const kept = mountOrderRef.current.filter((key) => byKey.has(key));
    for (const slot of secondarySlots) {
      const key = selectedKey(slot.item);
      if (!kept.includes(key)) kept.push(key);
    }
    mountOrderRef.current = kept;
    return kept.map((key) => byKey.get(key)!);
  }, [secondarySlots]);

  const { dragKey, dragOverKey, dragEdge, dragCls, tileDragProps: dragProps } = usePaneDrag(isActive ? visibleOrder : [], moveToSplit);
  const tileDragProps = (key: string) => ({ ...dragProps(key), style: paneStyle(geometry.tiles[key]!) });

  const dropLabels = {
    top: t('watch.mvSplitAbove'), bottom: t('watch.mvSplitBelow'),
    left: t('watch.mvSplitLeft'), right: t('watch.mvSplitRight'), swap: t('watch.mvSwapAtLimit'),
    center: t('watch.mvSwap'),
  };
  const dropVeil = (key: string) => dragKey !== null ? (
    dragKey !== key
      ? <MultiViewDropHint edge={dragOverKey === key ? dragEdge : null} swap={paneDropMode(currentLayout, key, dragEdge) === 'swap'} labels={dropLabels} />
      : <span className="ts-mv-tile__dropveil" aria-hidden />
  ) : null;

  // Resolved at one level so chat tiles can be rendered without re-deriving the host.
  const chatParent = useChatParent();
  // Follows the sidebar's theme toggle live via the shared broadcast.
  const [chatTheme] = useChatTheme();
  /** Which stream each chat tile's tabs are showing, for the tile label. */
  const [chatTileActive, setChatTileActive] = useState<Record<string, string>>({});
  // Tabs for a chat tile: its own stream first, then every stream on the
  // board that has an embeddable chat (an archive primary has none live).
  const boardChats = useMemo<ChatStream[]>(() => [
    ...(primary.status === 'ended' ? [] : [{ streamId: primary.streamId, platform: primary.platform,
      videoId: primary.videoId, channelHandle: primary.channelHandle, channelDisplayName: primary.channelDisplayName }]),
    ...secondaryStreams,
  ].filter(s => s.platform !== 'twitch' || !!s.channelHandle), [primary, secondaryStreams]);
  const chatTabs = (own: ChatStream) => [own, ...boardChats.filter(s => s.streamId !== own.streamId)];

  const [headerHidden, setHeaderHidden] = useMultiViewHeaderHidden(isActive);
  const [mvLinkCopied, setMvLinkCopied] = useState(false);
  const mvCopyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (mvCopyTimerRef.current) window.clearTimeout(mvCopyTimerRef.current);
    };
  }, []);

  const copyMultiviewLink = useCallback(async () => {
    const byKey = new Map(secondarySlots.map((slot) => [selectedKey(slot.item), slot]));
    const hashItems: MvHashItem[] = [];
    for (const key of visibleOrder) {
      if (key === PRIMARY_TILE_KEY) continue;
      const slot = byKey.get(key);
      if (!slot) continue;
      const link = isMultiViewLinkId(slot.item.candidateId)
        ? multiViewLinkFromId(slot.item.candidateId)
        : streamToMvLink({
            platform: slot.candidate.platform,
            platformVideoId: slot.candidate.platformVideoId,
            channelHandle: slot.candidate.channel.platformHandle,
            isArchive: slot.candidate.isArchive === true,
          });
      if (!link) continue;
      hashItems.push({ kind: slot.item.kind, link });
    }
    const url = buildMultiViewShareUrl(window.location.href, hashItems);
    if (!url) return;
    const ok = await copyTextWithFallback(url, t('watch.copyLinkPrompt'));
    if (ok) {
      setMvLinkCopied(true);
      if (mvCopyTimerRef.current) window.clearTimeout(mvCopyTimerRef.current);
      mvCopyTimerRef.current = window.setTimeout(() => setMvLinkCopied(false), 1600);
    }
  }, [secondarySlots, visibleOrder, t]);
  // With the header hidden, its controls come back from the main tile's bar,
  // which sits below the video rather than over the cross-origin player.
  const showHeaderButton = headerHidden ? (
    <button type="button" className="ts-mv-tile__mute" aria-label={t('watch.mvShowHeader')} title={t('watch.mvShowHeader')}
      onClick={() => setHeaderHidden(false)}>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M9 13l3 3 3-3" />
      </svg>
    </button>
  ) : null;

  // The docked picker lies over the board (the single player too, before
  // any tile is added). Twitch pauses a player the page started while it is
  // covered; each player plays such a tile again once the picker closes.
  const pickerShown = panelOpen && isDesktop;
  const primaryMuted = isTileMuted(PRIMARY_TILE_KEY, unmutedKeys);
  const primaryKeyboard =
    !isActive || resolvedHero === PRIMARY_TILE_KEY || heroIsChatTile(resolvedHero);

  return (
    <div className={`ts-mv-surface${isActive ? ' is-active' : ''}`} data-tiles={tileCount}>
      <div ref={gridRef} className={`ts-mv-grid${isActive ? ' ts-mv-grid--panes' : ''}`} data-tiles={tileCount}>
        <div
          className={`ts-mv-tile ts-mv-tile--primary${isActive && resolvedHero === PRIMARY_TILE_KEY ? ' is-hero' : ''}${isActive ? dragCls(PRIMARY_TILE_KEY) : ''}`}
          {...(isActive ? tileDragProps(PRIMARY_TILE_KEY) : {})}
        >
          <div className="ts-mv-tile__viewport">
            {children({
              isActive,
              // Twitch's embed rejects autoplay whenever its visibility
              // observer sees the docked picker overlapping even a sliver of
              // the player. Wait until that panel closes; YouTube does not
              // impose the same restriction and can start immediately.
              autoPlay:
                isActive &&
                shouldRequestMultiViewAutoplay(
                  primary.platform,
                  PRIMARY_TILE_KEY,
                  pendingAutoplayKeys,
                  panelOpen,
                ),
              muted: isActive ? primaryMuted : false,
              muteEpoch,
              covered: pickerShown,
              enableKeyboard: primaryKeyboard,
              onMutedChange: (muted) => setKeyMuted(PRIMARY_TILE_KEY, muted),
              onAutoplaySettled: () => settleAutoplayKey(PRIMARY_TILE_KEY),
            })}
          </div>
          {isActive ? (
            <MultiViewTileBar
              extra={resolvedHero === PRIMARY_TILE_KEY ? showHeaderButton : null}
              name={primary.channelDisplayName}
              isHero={resolvedHero === PRIMARY_TILE_KEY}
              isMuted={primaryMuted}
              isChat={false}
              showMute
              canPromote={resolvedHero !== PRIMARY_TILE_KEY}
              onPromote={() => promoteTile(PRIMARY_TILE_KEY)}
              onToggleMute={() => toggleMuteKey(PRIMARY_TILE_KEY)}
            />
          ) : null}
          {isActive && dropVeil(PRIMARY_TILE_KEY)}
        </div>
        {stableSlots.map(({ item, candidate }) => {
          const key = selectedKey(item);
          const isHero = resolvedHero === key;
          const tileMuted = isTileMuted(key, unmutedKeys);
          if (item.kind === 'stream') {
            return (
              <div
                key={key}
                className={`ts-mv-tile ts-mv-tile--secondary${isHero ? ' is-hero' : ''}${dragCls(key)}`}
                {...tileDragProps(key)}
              >
                <div className="ts-mv-tile__viewport">
                  <Player
                    platform={candidate.platform}
                    videoId={candidate.platformVideoId}
                    channelHandle={candidate.channel.platformHandle}
                    autoPlay={shouldRequestMultiViewAutoplay(
                      candidate.platform,
                      key,
                      pendingAutoplayKeys,
                      panelOpen,
                    )}
                    muted={tileMuted}
                    muteEpoch={muteEpoch}
                    covered={pickerShown}
                    enableKeyboard={isHero}
                    trackPlayback={false}
                    onMutedChange={(muted) => setKeyMuted(key, muted)}
                    onAutoplaySettled={() => settleAutoplayKey(key)}
                    // A pasted archive must not "rejoin live" when it ends.
                    isEnded={candidate.isLink && linkInfo[candidate.id]?.isLive === false}
                    onVideoInfo={candidate.isLink && candidate.platform === 'youtube'
                      ? (info) => recordLinkInfo(candidate.id, info) : undefined}
                  />
                </div>
                <MultiViewTileBar
                  extra={isHero ? showHeaderButton : null}
                  name={candidate.channel.displayName}
                  isHero={isHero}
                  isMuted={tileMuted}
                  isChat={false}
                  showMute
                  canPromote={!isHero}
                  onPromote={() => promoteTile(key)}
                  onToggleMute={() => toggleMuteKey(key)}
                  onRemove={() => removeSlot(item)}
                />
                {dropVeil(key)}
              </div>
            );
          }
          const chatStream: ChatStream = {
            streamId: candidate.id,
            platform: candidate.platform,
            videoId: candidate.platformVideoId,
            channelHandle: candidate.channel.platformHandle,
            channelDisplayName: candidate.channel.displayName,
          };
          return (
            <div
              key={key}
              className={`ts-mv-tile ts-mv-tile--secondary ts-mv-tile--chat${isHero ? ' is-hero' : ''}${dragCls(key)}`}
              {...tileDragProps(key)}
            >
              <div className="ts-mv-tile__viewport">
                {chatParent ? (
                  // Tabs switch this tile between every open stream's chat, so
                  // one chat tile serves the whole board (Holodex-style).
                  <ChatPanel primary={chatStream} parent={chatParent} chatTheme={chatTheme}
                    allStreams={chatTabs(chatStream)} instanceKey={key} initialActiveId={chatStream.streamId}
                    onActiveChange={(id) => setChatTileActive(prev => prev[key] === id ? prev : { ...prev, [key]: id })} />
                ) : (
                  <div className="ts-chat-fallback">{t('watch.chatLoading')}</div>
                )}
              </div>
              <MultiViewTileBar
                extra={isHero ? showHeaderButton : null}
                name={chatTabs(chatStream).find(s => s.streamId === chatTileActive[key])?.channelDisplayName
                  ?? candidate.channel.displayName}
                isHero={isHero}
                isMuted={tileMuted}
                isChat
                showMute={false}
                canPromote={!isHero}
                onPromote={() => promoteTile(key)}
                onToggleMute={() => toggleMuteKey(key)}
                onRemove={() => removeSlot(item)}
              />
              {dropVeil(key)}
            </div>
          );
        })}
      </div>

      {isActive && <MultiViewLayoutControls totalCount={tileCount} panelOpen={panelOpen}
        canResetSizes={canResetSizes} canResetLayout={canResetLayout}
        onTogglePanel={() => setPanelOpen(prev => !prev)} dividers={geometry.dividers}
        onResize={(path, ratio) => { markLayoutDirty(); setLayout(resizePane(currentLayout, path, ratio)); }}
        onResetSizes={() => { markLayoutDirty(); setLayout(resetPaneSizes(currentLayout, paneBox)); }} onResetLayout={resetLayout}
        onCopyLink={copyMultiviewLink} linkCopied={mvLinkCopied}
        onHideHeader={() => setHeaderHidden(true)} />}


      {pickerShown && (
        <MultiViewPicker
          variant="dock"
          labels={{
            title: t('watch.multiView'),
            scope: t('mvp.watchScope', { count: pickerCandidates.length }),
            boardHeading: t('mvp.boardHeading'),
            boardHint: t('watch.mvSplitHint'),
            budget: t('mvp.budget', { count: pickerTiles.length, limit: SECONDARY_LIMIT + 1 }),
            budgetRemaining: t('mvp.budgetRemaining', {
              count: SECONDARY_LIMIT + 1 - pickerTiles.length,
            }),
            budgetFull: t('mvp.budgetFull'),
            listHeading: t('mvp.listWatch'),
            mainWindow: t('mvp.mainWindow'),
            screen: t('mvp.screen'),
            screenOn: t('mvp.screenOn'),
            chat: t('mvp.chat'),
            chatOn: t('mvp.chatOn'),
            screenNoun: t('mvp.screenNoun'),
            chatNoun: t('mvp.chatNoun'),
            guest: t('mvp.guest'),
            guestOf: (names) => t('mvp.guestOf', { name: names.join(' / ') }),
            guestsElsewhere: t('mvp.guestsElsewhere'),
            link: t('mvp.linkTag'),
            watching: t('mvp.watching'),
            remove: t('mvp.remove'),
            close: t('watch.multiViewClosePanel'),
            dragHint: t('watch.mvSplitHint'),
            promote: t('mvp.promote'),
            promoteBlocked: t('mvp.promoteBlocked'),
            empty: t('mvp.empty'),
            emptyHero: t('mvp.emptyHero'),
            noSources: t('watch.multiViewNoOtherLive'),
            chatUnavailable: t('watch.chatTwitchUnavailableShort'),
            viewers: (n) => t('watch.viewersShort', { count: formatViewerCount(n) }),
          }}
          dropLabels={dropLabels}
          candidates={pickerCandidates}
          tiles={pickerTiles}
          layout={mapPaneKeys(currentLayout, (key) => {
            if (key === PRIMARY_TILE_KEY) return `stream:${primary.streamId}`;
            const at = key.indexOf(':');
            return `${key.slice(0, at)}:${rowIdOf(key.slice(at + 1))}`;
          })}
          onSplit={(source, target, edge) => {
            const key = (item: MvSelectionItem) => item.kind === 'stream' && item.candidateId === primary.streamId
              ? PRIMARY_TILE_KEY : selectedKey(fromPickerItem(item));
            moveToSplit(key(source), key(target), edge);
          }}
          limit={SECONDARY_LIMIT + 1}
          // The main window is purely visual here — nothing navigates — so
          // any tile may hold slot 0, chat included.
          canLead={() => true}
          // Everything except the stream this page is playing.
          canRemove={(item) =>
            !(item.kind === 'stream' && item.candidateId === primary.streamId)
          }
          onChange={applyPickerTiles}
          onClose={closePanel}
          listTools={<MultiViewLinkForm onAdd={addLink} />}
          notice={
            selectedItems.length === 0 && savedItems.length > 0 ? (
              <>
                <span>{t('watch.multiViewPaused')}</span>
                <button type="button" className="ts-mvp__clear" onClick={restoreSavedLayout}>
                  {t('watch.multiViewLoadPrevious')}
                </button>
              </>
            ) : null
          }
          footer={
            <>
              <button
                type="button"
                className="ts-mvp__clear"
                disabled={selectedItems.length === 0}
                onClick={clearAll}
              >
                {t('mvp.clearOthers')}
              </button>
              <span className="ts-mvp__live">{t('mvp.applyLive')}</span>
            </>
          }
        />
      )}
    </div>
  );
}
