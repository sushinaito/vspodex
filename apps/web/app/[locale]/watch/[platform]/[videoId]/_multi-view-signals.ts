'use client';

/**
 * Tiny custom-event bus connecting `<WatchQuickActions>` (the toolbar button)
 * to `<MultiViewSurface>` (the component that actually owns the multiview
 * state). `<PlayerSurface>` orchestrates the primary player around it.
 *
 * They live in different parts of the watch page DOM and the page itself is a
 * Server Component, so we can't lift state up to a shared parent. A pair of
 * `window` events with a typed detail object is the simplest solution that
 * keeps both components independent client components.
 *
 * Two channels:
 *   - **toggle** — quick-actions → surface ("user clicked the multi-view button")
 *   - **state**  — surface → quick-actions ("here's the current count, panel
 *                  open/closed, whether multi-view is even available")
 *
 * The latest state snapshot is cached on this module so quick-actions can
 * read it on mount even if surface hasn't dispatched yet.
 */

export const MV_TOGGLE_EVENT = 'watch:mv-toggle';
export const MV_STATE_EVENT = 'watch:mv-state';
/**
 * Fired by the header layout switch when the viewer picks the default or
 * theater layout while multi-view is active. The surface pauses rather than
 * clears: the tiles move back into the saved layout the picker offers to
 * restore, and the stored layout is left intact.
 */
export const MV_EXIT_EVENT = 'watch:mv-exit';
/**
 * Fired by the "open multi-view with live collaborators" banner to hand a
 * pre-built layout to `<MultiViewSurface>`. Detail carries the secondary tiles
 * the surface should mount immediately, bypassing the candidate picker.
 */
export const MV_ACTIVATE_EVENT = 'watch:mv-activate';

/** Slim chat-relevant view of a stream that's mounted in the multi-view grid. */
export interface MultiViewSecondaryStream {
  streamId: string;
  platform: 'youtube' | 'twitch';
  videoId: string;
  channelHandle: string | null;
  channelDisplayName: string;
}

/** Detail payload for {@link MV_ACTIVATE_EVENT}. */
export interface MultiViewActivatePayload {
  /** Append late suggestions without replacing the current layout or audio. */
  mode?: 'append';
  primaryStreamId?: string;
  items: Array<{ kind: 'stream' | 'chat'; candidateId: string }>;
}

export type MultiViewActivateEvent = CustomEvent<MultiViewActivatePayload>;

export interface MultiViewState {
  /** Identifies the surface that emitted this snapshot across client navigation. */
  primaryStreamId: string;
  /** True when the surface has determined multi-view can run (desktop + has candidates). */
  isAvailable: boolean;
  /** True when ≥1 secondary tile is mounted. */
  isActive: boolean;
  /** True while the candidate-picker panel is open. */
  panelOpen: boolean;
  /** Number of secondary tiles currently mounted (0..secondaryLimit). */
  secondaryCount: number;
  /** Includes selections still resolving, so suggestions cannot overfill the grid. */
  selectedCount?: number;
  selectedStreamIds?: string[];
  /** Maximum number of secondary tiles. The total tile count is +1 for primary. */
  secondaryLimit: number;
  /** Secondary tiles in display order. Used by `<Chat>` to expose per-stream chat tabs. */
  secondaryStreams: MultiViewSecondaryStream[];
}

export type MultiViewStateEvent = CustomEvent<MultiViewState>;

let latest: MultiViewState | null = null;

export function getLatestMultiViewState(): MultiViewState | null {
  return latest;
}

/** Subscribe React external-store consumers to multi-view state changes. */
export function subscribeMultiViewState(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => onStoreChange();
  window.addEventListener(MV_STATE_EVENT, handler);
  return () => window.removeEventListener(MV_STATE_EVENT, handler);
}

export function dispatchMultiViewToggle(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(MV_TOGGLE_EVENT));
}

export function dispatchMultiViewExit(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(MV_EXIT_EVENT));
}

export function dispatchMultiViewState(state: MultiViewState): void {
  latest = state;
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<MultiViewState>(MV_STATE_EVENT, { detail: state }));
}

/** Retire a surface's readiness when it unmounts or changes primary stream. */
export function clearMultiViewState(primaryStreamId: string): void {
  if (!latest || latest.primaryStreamId !== primaryStreamId) return;
  dispatchMultiViewState({
    ...latest,
    isAvailable: false,
    isActive: false,
    panelOpen: false,
    secondaryCount: 0,
    selectedCount: 0,
    selectedStreamIds: [],
    secondaryStreams: [],
  });
}
