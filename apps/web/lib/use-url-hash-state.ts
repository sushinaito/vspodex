'use client';

import { useEffect, useState } from 'react';

/**
 * Search, sort and page of a client-filtered list, kept in the URL fragment.
 *
 * A fragment rather than a query: these pages filter rows the server already
 * sent, and their cached HTML is keyed on the URL. A `?q=` twin would miss the
 * response cache and render (and read the database) per request on every
 * reload or shared link; a fragment never reaches the server. Writes use
 * `history.replaceState`, so typing adds no history entries and causes no
 * navigation, while Back to the page and copied links keep the view.
 */
export function readHashParams(hash: string): URLSearchParams {
  return new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
}

/** Non-empty values only, so the default view has no fragment at all. */
export function hashParamsString(values: Record<string, string | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
  return params.toString();
}

export function hrefWithHash(href: string, hash: string): string {
  const base = href.split('#')[0]!;
  return hash ? `${base}#${hash}` : base;
}

/**
 * Restore from the fragment once after mount (the server render and the first
 * client render use the defaults, so hydration matches), then mirror `values`
 * into it. Returns whether the restore has run: callers that fetch on a
 * restored value wait for it rather than fetching the default first.
 */
export function useUrlHashState(
  values: Record<string, string | null | undefined>,
  restore: (params: URLSearchParams) => void,
): boolean {
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    restore(readHashParams(window.location.hash));
    // Deliberately after hydration: the fragment never reaches the server.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRestored(true);
    // Read once, on mount; later changes flow the other way.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const hash = hashParamsString(values);
  useEffect(() => {
    if (!restored) return;
    const next = hrefWithHash(window.location.href, hash);
    if (next !== window.location.href) window.history.replaceState(window.history.state, '', next);
  }, [restored, hash]);
  return restored;
}
