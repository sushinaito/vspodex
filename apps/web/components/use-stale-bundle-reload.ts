'use client';

import { useEffect, useState } from 'react';
import { isRscConnectionClosedError } from '@/lib/sentry-shared';
import { isStaleBundleError, markAutoReload } from '@/lib/stale-bundle';

/**
 * Error-boundary companion: when the caught error is a stale-bundle failure
 * (a post-deploy client importing chunk URLs the new deployment no longer
 * serves — see lib/stale-bundle.ts) or React Flight's `Connection closed.`
 * abort (truncated RSC stream — see lib/sentry-shared.ts), trigger ONE hard
 * reload, which is the only thing that can heal such a client. Returns true
 * while the reload is in flight so the boundary can render a quiet
 * placeholder instead of the fatal-error copy the viewer could do nothing
 * about.
 *
 * Storage failure (e.g. a browser refusing sessionStorage) skips the auto
 * reload entirely rather than risking an untracked reload loop — the manual
 * error UI still offers the same way out.
 */
export function useStaleBundleReload(error: unknown): boolean {
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    const staleBundle = isStaleBundleError(error);
    const rscClosed = isRscConnectionClosedError(error);
    if (!staleBundle && !rscClosed) return;
    let allowed = false;
    try {
      allowed = markAutoReload(Date.now(), window.sessionStorage);
    } catch {
      allowed = false;
    }
    if (!allowed) return;
    if (staleBundle) {
      console.warn('[stale-bundle] chunk from a previous deployment failed to load; reloading once');
    } else {
      console.warn('[rsc] streamed response closed before the page finished; reloading once');
    }
    setReloading(true);
    window.location.reload();
  }, [error]);

  return reloading;
}
