'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};
const getSlot = () => document.getElementById('watch-toolbar-slot');
const getServerSlot = () => null;

/**
 * The header's watch slot, which holds layout controls and focused-view Notes.
 * The header renders
 * it before the page, so reading it once is enough. Mobile hides the site
 * header on watch pages; there, notes and chat theme sit in the details
 * action row instead, and theater and multi-view are desktop-only.
 */
export function useWatchToolbarSlot() {
  return useSyncExternalStore(subscribe, getSlot, getServerSlot);
}

const desktopQuery = '(min-width: 768px)';

function subscribeToFocusedLayout(onChange: () => void) {
  // Theater and active multi-view share the class owned by WatchQuickActions.
  // Observe that single source of truth, including restored/cross-tab prefs.
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  const desktop = window.matchMedia(desktopQuery);
  desktop.addEventListener('change', onChange);
  return () => {
    observer.disconnect();
    desktop.removeEventListener('change', onChange);
  };
}

function getFocusedSlot() {
  return document.body.classList.contains('theater-mode')
    && window.matchMedia(desktopQuery).matches
    ? getSlot()
    : null;
}

/** Keep Notes inline unless the desktop focused layout hides its action row. */
export function useFocusedWatchToolbarSlot() {
  return useSyncExternalStore(subscribeToFocusedLayout, getFocusedSlot, getServerSlot);
}
