'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

/**
 * `false` on the server and during the hydration render, `true` from the
 * first post-hydration render on.
 *
 * The `useSyncExternalStore` form keeps the hydration render byte-identical
 * to the server markup and then re-renders once, without the
 * `useEffect(() => setMounted(true))` idiom — which is what
 * `react-hooks/set-state-in-effect` flags, and which costs the same extra
 * render anyway.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot);
}
