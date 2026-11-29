'use client';

import { useCallback, useEffect, useState } from 'react';
import { CommandPalette } from '@/components/command-palette';

/**
 * Global keydown listener + palette mount. Mounted once in the root layout
 * so the shortcut works on every page. Listens for:
 *
 *   - Cmd-K / Ctrl-K (anywhere)
 *   - `/` when no input/textarea/contenteditable is focused — vim-style
 *     focus-into-search shortcut that mustn't fight with the YT chat input,
 *     comment boxes, etc.
 *   - `Escape` while open
 *
 * Also exposes a custom `tsubaki:open-cmdk` window event so other
 * components (the header's mobile search icon) can open the palette
 * without prop-drilling.
 */
export function CommandPaletteTrigger() {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    function isTextEntryTarget(el: EventTarget | null): boolean {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (el.isContentEditable) return true;
      return false;
    }

    function onKey(e: KeyboardEvent) {
      // Cmd-K / Ctrl-K — global, fires even when an input has focus so
      // the user can summon the palette mid-typing somewhere else.
      // Prevent default so it doesn't trigger the browser's built-in
      // Find/Search affordance.
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((prev) => !prev);
        return;
      }

      // `/` — vim-style. Only when no text-entry target is focused;
      // otherwise it'd hijack every literal slash a user tries to type.
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (isTextEntryTarget(e.target)) return;
        e.preventDefault();
        setOpen(true);
        return;
      }

      // Escape — only handled here when the palette is open AND the
      // event hasn't already been swallowed by the palette's internal
      // onKeyDown. The palette's keydown handler stops the prop on the
      // way up, so this path is for the edge case where focus has
      // escaped the dialog.
      if (e.key === 'Escape') {
        setOpen((prev) => {
          if (!prev) return prev;
          return false;
        });
      }
    }

    function onOpenEvent() {
      setOpen(true);
    }

    window.addEventListener('keydown', onKey);
    window.addEventListener('tsubaki:open-cmdk', onOpenEvent);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('tsubaki:open-cmdk', onOpenEvent);
    };
  }, []);

  return <CommandPalette open={open} onClose={close} />;
}
