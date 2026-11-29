'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { avatarAt } from '@/lib/img';
import { useI18n } from '@/components/i18n-provider';
import type { CollaboratorPreview } from './types';

// Width must match max-width on .ts-cs-collab-popover so the right-edge fit
// check below picks the right pivot.
const POPOVER_MAX_W = 256;
const POPOVER_GAP = 6;
const VIEWPORT_PAD = 8;

interface Props {
  count: number;
  briefs?: CollaboratorPreview[];
  /** Variant-specific class for the chip itself (e.g. `ts-cs-row__collab`). */
  className: string;
}

export function CollabPill({ count, briefs, className }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const [mounted, setMounted] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const label = t('stream.collabCount', { count });
  const hasList = briefs && briefs.length > 0;

  useEffect(() => setMounted(true), []);

  const cancelClose = () => {
    if (closeTimerRef.current != null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 120);
  };

  // Compute portal coordinates from the trigger's bounding rect. Uses
  // viewport-relative (fixed) coords; closes on scroll so we don't have to
  // continuously track the trigger. Flips above the trigger if rendering
  // below would clip the popover at the viewport bottom — important for
  // cards that sit in the lower half of the screen.
  const recomputeCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    // Use measured popover height once it's in the DOM, otherwise 0
    // (skip the flip on the first pre-mount pass).
    const popH = popoverRef.current?.offsetHeight ?? 0;
    // Prefer left-align under the trigger, but if that would overflow the
    // viewport on the right, right-align to the trigger's right edge.
    const left = Math.min(rect.left, window.innerWidth - POPOVER_MAX_W - VIEWPORT_PAD);
    const belowTop = rect.bottom + POPOVER_GAP;
    const overflowsBelow = popH > 0 && belowTop + popH > window.innerHeight - VIEWPORT_PAD;
    const aboveTop = rect.top - POPOVER_GAP - popH;
    const fitsAbove = aboveTop >= VIEWPORT_PAD;
    const top = overflowsBelow && fitsAbove ? aboveTop : belowTop;
    const nextLeft = Math.max(VIEWPORT_PAD, left);
    setCoords((prev) => {
      if (prev && prev.top === top && prev.left === nextLeft) return prev;
      return { top, left: nextLeft };
    });
  }, []);

  // Callback ref: when the popover element mounts (or unmounts), re-measure
  // so the flip decision uses its real height instead of the 0 fallback.
  const setPopoverEl = useCallback(
    (el: HTMLDivElement | null) => {
      popoverRef.current = el;
      if (el) recomputeCoords();
    },
    [recomputeCoords],
  );

  useLayoutEffect(() => {
    if (!open) return;
    recomputeCoords();
  }, [open, recomputeCoords]);

  useEffect(() => () => cancelClose(), []);

  useEffect(() => {
    if (!open) return;
    const onDocPointer = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    // Close on page/ancestor scroll so the popover doesn't drift away from
    // the trigger (we use fixed positioning + cached coords). But IGNORE
    // scroll events originating inside the popover itself — the briefs list
    // has `overflow-y: auto` and a `max-height`, so scrolling through many
    // collaborators would otherwise dismiss the popover the moment the
    // user touched the scrollbar.
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onResize = () => recomputeCoords();
    document.addEventListener('pointerdown', onDocPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDocPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  if (!hasList) {
    return <span className={className}>{label}</span>;
  }

  const popover = open && coords ? (
    <div
      ref={setPopoverEl}
      className="ts-cs-collab-popover"
      role="dialog"
      aria-label={label}
      style={{ top: coords.top, left: coords.left }}
      onMouseEnter={cancelClose}
      onMouseLeave={scheduleClose}
    >
      <ul className="ts-cs-collab-popover__list">
        {briefs!.map((b) => {
          const avatar = avatarAt(b.avatarUrl, 48);
          return (
            <li key={`${b.kind}:${b.id}`} className="ts-cs-collab-popover__row">
              {avatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={avatar}
                  alt=""
                  className="ts-cs-collab-popover__avatar"
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <span className="ts-cs-collab-popover__avatar-fallback" aria-hidden>
                  {b.displayName.slice(0, 1)}
                </span>
              )}
              <span className="ts-cs-collab-popover__name">{b.displayName}</span>
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;

  return (
    <>
      <button
        type="button"
        ref={triggerRef}
        className={`${className} ts-cs-collab-trigger`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onMouseEnter={() => {
          cancelClose();
          setOpen(true);
        }}
        onMouseLeave={scheduleClose}
      >
        {label}
      </button>
      {mounted && popover ? createPortal(popover, document.body) : null}
    </>
  );
}
