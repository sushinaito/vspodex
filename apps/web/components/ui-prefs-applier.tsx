'use client';

import { useEffect } from 'react';
import { useHydrated } from '@/components/use-hydrated';
import { useUiPrefs } from '@/lib/preferences/use-ui-prefs';

/**
 * Mirrors the user's client-side visual preferences onto <html data-density>
 * and <html data-hide-viewers> so global CSS can act on them. Mounted once in
 * the root layout (ThemeScript sets data-hide-viewers before first paint).
 * Reads the shared preference store, so changes from the settings page in
 * this tab and from any other tab (including cleared storage) apply without a
 * reload. Motion follows the OS `prefers-reduced-motion` setting directly in
 * CSS; there is no in-app override to mirror.
 */
export function UiPrefsApplier() {
  const { density, hideViewerCounts } = useUiPrefs();
  // The hydration render sees the server defaults; applying those would undo
  // the head script's attribute for a frame. Wait for the stored values.
  const hydrated = useHydrated();
  useEffect(() => {
    if (!hydrated) return;
    const root = document.documentElement;
    root.dataset.density = density;
    root.toggleAttribute('data-hide-viewers', hideViewerCounts);
  }, [hydrated, density, hideViewerCounts]);
  return null;
}
