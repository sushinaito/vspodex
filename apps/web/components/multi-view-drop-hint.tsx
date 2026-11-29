import type { PaneDropZone, SplitEdge } from '@/lib/multi-view-layout';

/** `swap` labels an edge drop that swaps at the line cap; `center` the swap zone. */
export type PaneDropLabels = Record<SplitEdge | 'swap' | 'center', string>;

/** Covers embedded frames only during a drag so the parent receives drop events. */
export function MultiViewDropHint({ edge, swap, labels }: {
  edge: PaneDropZone | null; swap: boolean; labels: PaneDropLabels;
}) {
  return <div className="ts-mv-dropzones" aria-hidden>
    {/* The swap zone stays outlined while hovering so it can be aimed at. */}
    {edge ? <i className="ts-mv-dropzones__center" data-active={edge === 'center'} /> : null}
    {edge ? <span data-edge={edge} data-swap={swap}>{labels[edge === 'center' ? 'center' : swap ? 'swap' : edge]}</span> : null}
  </div>;
}
