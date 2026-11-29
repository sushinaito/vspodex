'use client';

import { useEffect, useState } from 'react';

/**
 * The "now" that time-derived display state renders against.
 *
 * Deriving from a bare render-time `Date.now()` breaks on prerendered pages:
 * the CDN serves HTML baked minutes — or, at a 1y `s-maxage`, months — ago, so
 * the server's "Upcoming" no longer matches the client's "Starting soon" at
 * hydration. That is a structural mismatch (React #418), and React responds by
 * throwing away the server HTML and re-rendering the whole root.
 *
 * Seeding from the page's baked `renderedAtMs` makes the first client render
 * reproduce the server exactly; the mount effect then corrects to the real
 * clock a frame later and keeps ticking, so labels also stay honest on a
 * long-open tab — which the bare version never did between refreshes.
 *
 * Dynamic pages may omit the seed: there bake and hydration are the same
 * second, which is the same exposure the bare `Date.now()` always had.
 *
 * Extracted from `components/console/grid.tsx` (PR #777) once a second caller
 * needed it — the channel directory had the identical bug. Keep it in one
 * place: the seed-then-correct ordering is easy to get subtly wrong, and the
 * failure is silent in dev, where bake and hydration are milliseconds apart.
 */
export function useDisplayClock(renderedAtMs?: number): number {
  const [nowMs, setNowMs] = useState(() => renderedAtMs ?? Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return nowMs;
}
