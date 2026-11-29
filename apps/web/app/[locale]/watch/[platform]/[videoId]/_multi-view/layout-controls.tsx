'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useWatchToolbarSlot } from '../_toolbar-slot';
import type { PaneDivider } from '@/lib/multi-view-layout';
import { PaneResizeHandle } from '@/components/pane-resize-handle';
import { useI18n } from '@/components/i18n-provider';

const subscribeSupport = () => () => {};
const fullscreenSupport = () => !!document.fullscreenEnabled;
const serverFullscreenSupport = () => false;
const subscribeFullscreen = (notify: () => void) => {
  document.addEventListener('fullscreenchange', notify);
  return () => document.removeEventListener('fullscreenchange', notify);
};

/** Browser fullscreen preserves the existing iframe and its playback state. */
export function FullscreenButton({ target = '.ts-mv-tile', wholeGrid = false, compact = false }: { target?: string; wholeGrid?: boolean; compact?: boolean }) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  // Inside a tile or the board, the target is an ancestor; from the header
  // (compact) it is the page's one multi-view board.
  const resolve = () => (compact ? document.querySelector<HTMLElement>(target)
    : button.current?.closest<HTMLElement>(target)) ?? null;
  const active = useSyncExternalStore(subscribeFullscreen,
    () => { const element = resolve(); return !!element && document.fullscreenElement === element; },
    serverFullscreenSupport);
  const supported = useSyncExternalStore(subscribeSupport, fullscreenSupport, serverFullscreenSupport);
  const [failed, setFailed] = useState(false);
  const label = t(active ? 'watch.mvExitFullscreen' : wholeGrid ? 'watch.mvGridFullscreen' : 'watch.mvFullscreen');
  return <>
    <button ref={button} type="button" className="ts-mv-fullscreen" disabled={!supported}
      title={supported ? label : t('watch.mvFullscreenUnavailable')} aria-label={label} aria-pressed={active}
      onPointerDown={(e) => e.stopPropagation()} onDragStart={(e) => e.preventDefault()}
      onClick={async () => {
        setFailed(false);
        try {
          const element = resolve();
          if (!element) return;
          if (document.fullscreenElement === element) await document.exitFullscreen();
          else await element.requestFullscreen();
        } catch { setFailed(true); }
      }}>
      {wholeGrid && !compact ? label : <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d={active ? 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5' : 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5'} /></svg>}
    </button>
    {failed && <span role="status">{t('watch.mvFullscreenUnavailable')}</span>}
  </>;
}

export function usePaneBounds(grid: RefObject<HTMLDivElement | null>) {
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = grid.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setBounds({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [grid]);
  return bounds;
}

const HEADER_HIDDEN_KEY = 'watch:mvHeaderHidden';

/**
 * Hides the site header while multi-view is active, returning its 60px to
 * the board (the tablet feedback). Remembered per browser; the class is
 * applied only while the surface is active, so other pages are unaffected.
 */
const headerListeners = new Set<() => void>();
const subscribeHeaderHidden = (notify: () => void) => {
  headerListeners.add(notify);
  return () => { headerListeners.delete(notify); };
};
const readHeaderHidden = () => {
  try { return window.localStorage.getItem(HEADER_HIDDEN_KEY) === '1'; } catch { return false; }
};

export function useMultiViewHeaderHidden(active: boolean): [boolean, (hidden: boolean) => void] {
  const hidden = useSyncExternalStore(subscribeHeaderHidden, readHeaderHidden, () => false);
  useEffect(() => {
    const on = active && hidden;
    document.body.classList.toggle('mv-header-hidden', on);
    return () => document.body.classList.remove('mv-header-hidden');
  }, [active, hidden]);
  const setHidden = useCallback((next: boolean) => {
    try { window.localStorage.setItem(HEADER_HIDDEN_KEY, next ? '1' : '0'); } catch { /* storage blocked */ }
    headerListeners.forEach((notify) => notify());
  }, []);
  return [hidden, setHidden];
}

export function MultiViewLayoutControls({ totalCount, panelOpen, onTogglePanel, dividers, onResize, canResetSizes, canResetLayout, onResetSizes, onResetLayout, onCopyLink, linkCopied = false, onHideHeader }: {
  totalCount: number; panelOpen: boolean; onTogglePanel: () => void;
  dividers: PaneDivider[]; onResize: (path: string, ratio: number) => void;
  /** Resets show only when they would change something, keeping the bar quiet. */
  canResetSizes: boolean; canResetLayout: boolean;
  onResetSizes: () => void; onResetLayout: () => void;
  onCopyLink?: () => void; linkCopied?: boolean;
  onHideHeader: () => void;
}) {
  const { t } = useI18n();
  // On the watch page these join the header's layout switch instead of
  // taking their own 36px row above the board. The header's grid button
  // already opens the panel, so only the board controls move there.
  const headerSlot = useWatchToolbarSlot();
  // Fullscreen shows only the board, so the header is out of reach there:
  // render the in-board toolbar until fullscreen ends.
  const boardFullscreen = useSyncExternalStore(subscribeFullscreen,
    () => !!document.fullscreenElement?.matches('.ts-mv-surface'), serverFullscreenSupport);
  const slot = boardFullscreen ? null : headerSlot;
  const dividerLayer = <div className="ts-mv-dividers">
    {dividers.map(divider => <PaneResizeHandle key={divider.path} divider={divider} onResize={onResize} />)}
  </div>;
  if (slot) {
    const icon = (label: string, onClick: () => void, path: ReactNode) => (
      <button type="button" className="ts-watch-layout__option" aria-label={label} title={label} onClick={onClick}>
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{path}</svg>
      </button>
    );
    return <>
      {createPortal(
        <div className="ts-watch-layout ts-mv-header-controls" role="group" aria-label={t('watch.multiView')} title={t('watch.mvResizeHint')}>
          {canResetSizes && icon(t('watch.mvResetSizes'), onResetSizes, <><path d="M4 12h16" /><path d="M8 8l-4 4 4 4M16 8l4 4-4 4" /></>)}
          {canResetLayout && icon(t('watch.mvResetLayout'), onResetLayout, <><path d="M4 12a8 8 0 1 0 2.3-5.6" /><path d="M4 4v4h4" /></>)}
          {onCopyLink && icon(
            t(linkCopied ? 'watch.mvLinkCopied' : 'watch.mvCopyLink'),
            onCopyLink,
            linkCopied
              ? <path d="M5 13l4 4L19 7" />
              : <><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></>,
          )}
          <FullscreenButton target=".ts-mv-surface" wholeGrid compact />
          {icon(t('watch.mvHideHeader'), onHideHeader, <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M9 15l3-3 3 3" /></>)}
        </div>,
        slot,
      )}
      {dividerLayer}
    </>;
  }
  return <>
    <div className="ts-mv-layout-toolbar">
      <span>{t('watch.mvResizeHint')}</span>
      {canResetSizes && <button type="button" onClick={onResetSizes}>{t('watch.mvResetSizes')}</button>}
      {canResetLayout && <button type="button" onClick={onResetLayout}>{t('watch.mvResetLayout')}</button>}
      {onCopyLink && (
        <button type="button" onClick={onCopyLink}>
          {t(linkCopied ? 'watch.mvLinkCopied' : 'watch.mvCopyLink')}
        </button>
      )}
      <FullscreenButton target=".ts-mv-surface" wholeGrid />
      <button type="button" aria-label={t('watch.multiViewManageActive', { count: totalCount })}
        aria-expanded={panelOpen} aria-pressed={panelOpen} onClick={onTogglePanel}>
        {t('watch.multiView')} · {totalCount}
      </button>
    </div>
    {dividerLayer}
  </>;
}
