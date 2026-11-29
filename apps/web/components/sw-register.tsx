'use client';

import { useEffect } from 'react';

export function ServiceWorkerRegister() {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (process.env.NODE_ENV !== 'production') {
      navigator.serviceWorker
        .getRegistrations()
        .then((registrations) => Promise.all(registrations.map((registration) => registration.unregister())))
        .catch(() => {
          // Best-effort: local SW cleanup must never break the app.
        });
      if ('caches' in window) {
        window.caches
          .keys()
          .then((keys) => Promise.all(keys.filter((key) => key.startsWith('ts-')).map((key) => window.caches.delete(key))))
          .catch(() => {
            // Same as above: stale dev cache cleanup is opportunistic.
          });
      }
      return;
    }
    const idle =
      typeof window !== 'undefined' && 'requestIdleCallback' in window
        ? window.requestIdleCallback.bind(window)
        : (cb: () => void) => setTimeout(cb, 1);
    idle(() => {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Best-effort: a failed SW registration must never break the app.
      });
    });
  }, []);
  return null;
}
