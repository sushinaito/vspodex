'use client';

import { useRef, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { PANE_GAP, paneStyle, type PaneDivider } from '@/lib/multi-view-layout';

export function PaneResizeHandle({ divider, onResize }: { divider: PaneDivider; onResize: (path: string, ratio: number) => void }) {
  const { t } = useI18n();
  const region = useRef<HTMLDivElement>(null);
  const [resizing, setResizing] = useState(false);
  const stop = () => { drag.current = null; setResizing(false); };
  const drag = useRef<{ start: number; extent: number; ratio: number } | null>(null);
  const vertical = divider.axis === 'columns';
  const position = `calc(${divider.ratio * 100}% + ${PANE_GAP * (.5 - divider.ratio)}px)`;
  return <div ref={region} className="ts-mv-pane-resizer" style={paneStyle(divider.rect)}>
    <div role="separator" aria-label={t(vertical ? 'watch.mvResizeColumns' : 'watch.mvResizeRows')}
      aria-orientation={vertical ? 'vertical' : 'horizontal'} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={Math.round(divider.ratio * 100)} tabIndex={0} data-resizing={resizing || undefined} data-pane-path={divider.path}
      className={`ts-mv-divider ts-mv-divider--${vertical ? 'vertical' : 'horizontal'}`}
      style={vertical ? { left: position, top: 0 } : { top: position, left: 0 }}
      onPointerDown={e => {
        if (e.button !== 0 || !region.current) return;
        e.preventDefault(); e.stopPropagation(); e.currentTarget.focus();
        const rect = region.current.getBoundingClientRect();
        drag.current = { start: vertical ? e.clientX : e.clientY,
          extent: (vertical ? rect.width : rect.height) - PANE_GAP, ratio: divider.ratio };
        setResizing(true);
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const current = drag.current;
        if (current) onResize(divider.path, current.ratio + ((vertical ? e.clientX : e.clientY) - current.start) / Math.max(1, current.extent));
      }}
      onPointerUp={e => { stop(); if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }}
      onPointerCancel={stop} onLostPointerCapture={stop}
      onDoubleClick={() => onResize(divider.path, .5)}
      onKeyDown={e => {
        const delta = e.key === (vertical ? 'ArrowLeft' : 'ArrowUp') ? -.02 : e.key === (vertical ? 'ArrowRight' : 'ArrowDown') ? .02 : 0;
        if (!delta) return;
        e.preventDefault(); e.stopPropagation(); onResize(divider.path, divider.ratio + delta);
      }} />
  </div>;
}
