'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** Tabbable descendants of `root` in DOM order, skipping anything not laid out. */
function getFocusable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true' && el.getClientRects().length > 0,
  );
}

/**
 * Every active trap, oldest first. Only the newest owns Tab: two traps
 * active at once (the AI-subtitle notice with the shortcuts dialog opened
 * over it, or the mobile sheet under the same dialog) used to both handle
 * the keydown — the older one saw focus "outside" and pulled it back, the
 * newer one then saw the same and pulled it forward — pinning Tab to a
 * two-element ping-pong between the dialogs' first controls. A LIFO owner
 * matches what the viewer sees: the dialog that opened last is on top.
 */
const activeTraps: HTMLElement[] = [];

/** Whether some dialog currently traps focus — for callers that should not open a second one. */
export function hasActiveFocusTrap(): boolean {
  return activeTraps.length > 0;
}

interface FocusTrapOptions {
  /** Optional Escape dismissal owned only by the topmost dialog. */
  onEscape?: () => void;
  /**
   * Element to focus when the trap activates. Defaults to the first tabbable
   * descendant, then the container itself (given a tabindex so it can take
   * focus).
   */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Return focus to whatever had it before activation. Default true. */
  restoreFocus?: boolean;
}

/**
 * Modal focus management for a dialog-like element. While `active`:
 *   - focus moves inside on the next frame (so an open transition or a
 *     portal mount has committed and `inert` has been lifted),
 *   - Tab / Shift+Tab cycle within the container instead of escaping into
 *     the page underneath,
 *   - on deactivate or unmount, focus returns to the element that had it —
 *     if it is still in the document (a trigger that unmounted with the
 *     dialog is skipped rather than throwing focus at a detached node).
 *
 * Attach the returned ref to the mounted container. Callers can supply their
 * Escape dismissal through onEscape so nested dialogs share the same owner.
 *
 * Extracted from KeyboardShortcutsTrigger, which was the only dialog that
 * trapped focus; the mobile menu sheet and the AI-subtitle notice share it now.
 */
export function useFocusTrap<T extends HTMLElement>(
  active: boolean,
  { initialFocus, restoreFocus = true, onEscape }: FocusTrapOptions = {},
): RefObject<T | null> {
  const containerRef = useRef<T | null>(null);
  const escapeRef = useRef(onEscape);
  useEffect(() => { escapeRef.current = onEscape; }, [onEscape]);

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    activeTraps.push(container);

    const frame = window.requestAnimationFrame(() => {
      const target = initialFocus?.current ?? getFocusable(container)[0] ?? container;
      if (target === container && !container.hasAttribute('tabindex')) {
        container.setAttribute('tabindex', '-1');
      }
      target.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // Not the top of the stack: another dialog opened over this one and
      // owns the key until it closes.
      if (activeTraps[activeTraps.length - 1] !== container) return;
      if (e.key === 'Escape' && escapeRef.current) {
        e.preventDefault();
        e.stopPropagation();
        escapeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusables = getFocusable(container);
      if (focusables.length === 0) {
        e.preventDefault();
        container.focus();
        return;
      }
      const current = document.activeElement;
      const inside = current instanceof Node && container.contains(current);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const atEdge = e.shiftKey ? current === first : current === last;
      if (!inside || atEdge) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    // Capture phase, so the wrap-around runs before any bubbling handler on
    // the page (KeyboardShortcutsTrigger's window listener checks
    // defaultPrevented and stands down).
    document.addEventListener('keydown', onKeyDown, true);

    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown, true);
      const at = activeTraps.lastIndexOf(container);
      if (at >= 0) activeTraps.splice(at, 1);
      if (restoreFocus && previous?.isConnected) previous.focus();
    };
  }, [active, initialFocus, restoreFocus]);

  return containerRef;
}
