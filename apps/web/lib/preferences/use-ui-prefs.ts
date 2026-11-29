'use client';

import { useSyncExternalStore } from 'react';
import {
  getServerUiPrefsSnapshot,
  getUiPrefsSnapshot,
  subscribeUiPrefs,
  type UiPrefs,
} from './ui-prefs';

/**
 * The stored UI preferences, re-rendering on changes from this tab or another.
 * Server render and hydration see the defaults, so the markup always matches.
 */
export function useUiPrefs(): UiPrefs {
  return useSyncExternalStore(subscribeUiPrefs, getUiPrefsSnapshot, getServerUiPrefsSnapshot);
}
