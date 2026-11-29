'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/components/i18n-provider';
import {
  buildWatchShareUrl,
  buildXShareIntentUrl,
  canUseNativeShare,
  copyTextWithFallback,
  shareableStartSeconds,
} from '@/lib/share';
import { formatTimecode } from '@/lib/utils';
import { getCurrentPlayerTime } from './_player-time';
import '@/components/share-menu.css';

const MENU_WIDTH = 228;
/** Distance kept from the viewport edges. */
const EDGE = 8;
/** Gap between Share and the menu. */
const GAP = 6;
const noopSubscribe = () => () => {};
const clientTrue = () => true;
const serverFalse = () => false;

/**
 * Watch-page share menu: copy clean link, copy link at current playback
 * timestamp (`?t=<sec>`, only where the page honours it), 1-click X intent
 * (`#ぶいすぽ`), and native `navigator.share` when available.
 *
 * Rendered via portal positioned below the trigger (which sits below the
 * player), so it never overlaps Twitch multiview iframes. When the viewport
 * has no room for the whole menu, it scrolls inside the largest safe area
 * instead. Keyboard: focus moves to the first item on open, arrows and
 * Home/End move between items, Escape and Tab close it from Share.
 */
export function ShareButton({
  variant = 'icon',
  title,
  channelName,
  allowTimestamp = false,
}: {
  variant?: 'icon' | 'group';
  title?: string;
  channelName?: string;
  /**
   * Offer "Copy link at <time>" and put `?t=` in the X / native share. Only
   * for pages that seek to `?t=` (see `watchShareHonoursTimestamp`).
   */
  allowTimestamp?: boolean;
} = {}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const mounted = useSyncExternalStore(noopSubscribe, clientTrue, serverFalse);
  const [snapshotSec, setSnapshotSec] = useState<number | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const recomputeCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // Full content height, unaffected by the max-height set below.
    const h = menuRef.current?.scrollHeight ?? 0;
    const player = document.querySelector('.ts-watch-player')?.getBoundingClientRect() ?? null;
    // Never place the menu over the video player — covering a live Twitch
    // tile triggers Chromium's playback-pause heuristic. The player bounds
    // only placements that share its columns.
    const floorAt = (left: number) =>
      player && player.left < left + MENU_WIDTH && player.right > left
        ? Math.max(EDGE, player.bottom + 4)
        : EDGE;
    const viewportBottom = window.innerHeight - EDGE;
    const alignedLeft = Math.max(
      EDGE,
      Math.min(rect.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - EDGE),
    );
    const alignedFloor = floorAt(alignedLeft);
    const sideLeft = rect.left - MENU_WIDTH - GAP;
    // Safe areas in order of preference (below Share, above it, beside it),
    // each with where the menu sits in it when the whole menu fits.
    const areas: { left: number; top: number; bottom: number; place: 'start' | 'end' | 'trigger' }[] = [
      { left: alignedLeft, top: Math.max(rect.bottom + GAP, alignedFloor), bottom: viewportBottom, place: 'start' },
      { left: alignedLeft, top: alignedFloor, bottom: rect.top - GAP, place: 'end' },
    ];
    if (sideLeft >= EDGE) {
      areas.push({ left: sideLeft, top: floorAt(sideLeft), bottom: viewportBottom, place: 'trigger' });
    }
    const fits = areas.find((area) => area.bottom - area.top >= h);
    if (fits) {
      const top =
        fits.place === 'start' ? fits.top
        : fits.place === 'end' ? fits.bottom - h
        : Math.max(fits.top, Math.min(rect.top, fits.bottom - h));
      setCoords({ top, left: fits.left, maxHeight: fits.bottom - top });
      return;
    }
    // Nothing holds the whole menu: use the tallest area and scroll inside it.
    const tallest = areas.reduce((best, area) =>
      area.bottom - area.top > best.bottom - best.top ? area : best, areas[0]!);
    setCoords({ top: tallest.top, left: tallest.left, maxHeight: Math.max(0, tallest.bottom - tallest.top) });
  }, []);

  useLayoutEffect(() => {
    if (open) recomputeCoords();
  }, [open, recomputeCoords]);

  const attachMenu = useCallback(
    (node: HTMLDivElement | null) => {
      menuRef.current = node;
      if (!node) return;
      recomputeCoords();
      // The menu is portalled to the end of body; without this, Tab from
      // Share would walk the rest of the page before reaching it.
      node.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    },
    [recomputeCoords],
  );

  const closeAndFocusTrigger = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = event.currentTarget;
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const focusItem = (next: number) => {
      const item = items[(next + items.length) % items.length];
      if (!item) return;
      item.focus({ preventScroll: true });
      // Scroll only the menu, never the page, to keep the item visible.
      if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
      else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight) {
        menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
      }
    };
    // Keys pressed inside the menu are the menu's: the watch page's player
    // shortcuts (arrows for volume, Space to pause) listen on window.
    event.stopPropagation();
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusItem(index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusItem(index < 0 ? items.length - 1 : index - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusItem(0);
        break;
      case 'End':
        event.preventDefault();
        focusItem(items.length - 1);
        break;
      case 'Escape':
        event.preventDefault();
        closeAndFocusTrigger();
        break;
      case 'Tab':
        // Back on Share before the browser moves focus, so Tab continues
        // beside the trigger in page order.
        closeAndFocusTrigger();
        break;
      case ' ':
        if (document.activeElement instanceof HTMLAnchorElement) {
          event.preventDefault();
          document.activeElement.click();
        }
        break;
    }
  };

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAndFocusTrigger();
    };
    // Coordinates are fixed, so a page scroll would leave the menu floating
    // away from Share. The menu's own scrolling is not a page scroll.
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('focusin', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', recomputeCoords);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('focusin', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', recomputeCoords);
    };
  }, [open, recomputeCoords, closeAndFocusTrigger]);

  // A finished action removes the focused item with the menu, so focus goes
  // back to Share. Only while the menu is still open with focus in it: copy
  // awaits the clipboard, and if the viewer dismissed the menu by clicking or
  // tabbing elsewhere meanwhile, focus stays where they went.
  const finishAction = () => {
    const menu = menuRef.current;
    const active = document.activeElement;
    if (menu && (active === null || active === document.body || menu.contains(active))) {
      closeAndFocusTrigger();
    } else {
      setOpen(false);
    }
  };

  const flashCopied = () => {
    setCopied(true);
    finishAction();
    window.setTimeout(() => setCopied(false), 1600);
  };

  const toggleMenu = () => {
    setOpen((prev) => {
      if (!prev) {
        // Null past the 24 h the watch page seeks to: never offer a time the
        // recipient would not land on.
        setSnapshotSec(allowTimestamp ? shareableStartSeconds(getCurrentPlayerTime()) : null);
      }
      return !prev;
    });
  };

  const copyUrl = async (withTimestamp: boolean) => {
    const href = buildWatchShareUrl(
      window.location.href,
      withTimestamp ? snapshotSec : null,
    );
    const ok = await copyTextWithFallback(href, t('watch.copyLinkPrompt'));
    if (ok) flashCopied();
    else finishAction();
  };

  const nativeShare = async () => {
    const href = buildWatchShareUrl(window.location.href, snapshotSec);
    finishAction();
    try {
      await navigator.share({
        title: title ?? document.title,
        url: href,
      });
    } catch {
      // Dismissed by user.
    }
  };

  const currentHref = mounted ? window.location.href : '';
  const xIntentHref = currentHref
    ? buildXShareIntentUrl({
        url: buildWatchShareUrl(currentHref, snapshotSec),
        title: title ?? (mounted ? document.title : ''),
        channelName,
      })
    : 'https://x.com/intent/tweet';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={variant === 'group' ? 'ts-watch-action-group__btn' : 'ts-watch-action mw-icon-action'}
        data-copied={copied || undefined}
        onClick={toggleMenu}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('watch.share')}
        title={copied ? t('watch.copiedLink') : t('watch.share')}
      >
        <svg width={variant === 'group' ? 18 : 20} height={variant === 'group' ? 18 : 20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {copied ? (
            <path d="m5 12 4 4L19 6" />
          ) : (
            <>
              <path d="M12 16V3m-4 4 4-4 4 4" />
              <path d="M6 10H4v10h16V10h-2" />
            </>
          )}
        </svg>
        <span className={variant === 'group' ? undefined : 'mw-action-label'}>
          {copied ? t('watch.copiedLink') : t('watch.share')}
        </span>
      </button>

      {mounted && open && coords
        ? createPortal(
            <div
              ref={attachMenu}
              role="menu"
              aria-label={t('watch.shareMenuAria')}
              className="ts-share-menu"
              style={{ top: coords.top, left: coords.left, width: MENU_WIDTH, maxHeight: coords.maxHeight }}
              onKeyDown={onMenuKeyDown}
            >
              <button
                type="button"
                role="menuitem"
                className="ts-share-menu__item"
                onClick={() => void copyUrl(false)}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                  <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                </svg>
                <span>{t('watch.shareCopyLink')}</span>
              </button>

              {snapshotSec !== null && (
                <button
                  type="button"
                  role="menuitem"
                  className="ts-share-menu__item"
                  onClick={() => void copyUrl(true)}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7v5l3 2" />
                  </svg>
                  <span>{t('watch.shareCopyAtTime', { time: formatTimecode(snapshotSec) })}</span>
                </button>
              )}

              <a
                role="menuitem"
                className="ts-share-menu__item"
                href={xIntentHref}
                target="_blank"
                rel="noopener noreferrer"
                onClick={finishAction}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M17.8 3h3.1l-6.8 7.7L22 21h-6.2l-4.9-6.3L5.3 21H2.2l7.2-8.3L1.8 3h6.4l4.4 5.8L17.8 3zm-1.1 16.2h1.7L7.4 4.7H5.6l11.1 14.5z" />
                </svg>
                <span>{t('watch.shareOnX')}</span>
              </a>

              {canUseNativeShare() && (
                <button
                  type="button"
                  role="menuitem"
                  className="ts-share-menu__item"
                  onClick={() => void nativeShare()}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 16V3m-4 4 4-4 4 4" />
                    <path d="M6 10H4v10h16V10h-2" />
                  </svg>
                  <span>{t('watch.shareNative')}</span>
                </button>
              )}
            </div>,
            document.body,
          )
        : null}

      <span role="status" aria-live="polite" className="ts-sr-only">
        {copied ? t('watch.copiedLink') : ''}
      </span>
    </>
  );
}
