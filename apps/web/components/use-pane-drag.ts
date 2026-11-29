'use client';

import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { paneDropEdge, type PaneDropZone } from '@/lib/multi-view-layout';

/** Keys must contain only mounted, draggable targets; use [] while dragging is disabled. */
export function usePaneDrag(keys: readonly string[], onDrop: (from: string, to: string, zone: PaneDropZone) => void, swapOnly = false) {
  const source = useRef<string | null>(null);
  const cancelled = useRef(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [dragEdge, setDragEdge] = useState<PaneDropZone>('center');
  const endTileDrag = useCallback(() => {
    source.current = null;
    cancelled.current = false;
    setDragKey(null);
    setDragOverKey(null);
  }, []);
  useEffect(() => {
    if (source.current !== null && !keys.includes(source.current)) {
      endTileDrag();
      // Native dragend may never reach a removed caption. Ignore its transfer
      // payload even if the target becomes draggable again before release.
      cancelled.current = true;
    }
  }, [keys, endTileDrag]);
  const zone = (event: DragEvent<HTMLElement>): PaneDropZone => swapOnly ? 'center'
    : paneDropEdge(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect());
  const tileDragProps = (key: string) => ({
    draggable: true,
    'data-pane-key': key,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      cancelled.current = false;
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', key); } catch { /* The local ref retains the source. */ }
      source.current = key;
      setDragKey(key);
    },
    onDragEnd: endTileDrag,
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!source.current) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setDragOverKey(key);
      setDragEdge(zone(event));
    },
    onDragLeave: () => setDragOverKey(previous => previous === key ? null : previous),
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      const from = event.dataTransfer.getData('text/plain') || source.current;
      if (!cancelled.current && from && from !== key && keys.includes(from) && keys.includes(key)) onDrop(from, key, zone(event));
      endTileDrag();
    },
  });
  const dragCls = (key: string) => (dragKey === key ? ' is-dragging' : '')
    + (dragOverKey === key && dragKey !== null && dragKey !== key ? ' is-dropzone' : '');
  return { dragKey, dragOverKey, dragEdge, tileDragProps, dragCls };
}
