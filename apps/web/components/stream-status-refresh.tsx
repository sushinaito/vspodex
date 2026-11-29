'use client';

import { usePathname } from 'next/navigation';
import { toPublicPathname } from '@/lib/public-path';
import { AutoRefresh } from './auto-refresh';

/**
 * Both tiers sit at 60s while ISR is off (#842/#843): with the public page
 * families force-dynamic, every tick is a full serverless render plus the
 * sidebar re-prefetch fan-out, and the 30s fast tier alone doubled the Fluid
 * CPU bill. Re-split the tiers (fast back to 30s) only after the ISR revert
 * restores CDN absorption for these routes.
 */
const FAST_REFRESH_MS = 60_000;
const STANDARD_REFRESH_MS = 60_000;

/**
 * Keeps stream-bearing routes current after the worker moves a broadcast
 * between scheduled/live/ended buckets. Mounted once in the root layout so
 * every live, recent, channel, favorite, watch, and admin stream surface gets
 * the same no-reload status refresh behavior.
 */
export function StreamStatusRefresh() {
  const pathname = usePathname();
  const intervalMs = refreshIntervalForPath(pathname);
  if (intervalMs == null) return null;
  // Keyed on the pathname so every arrival at a stream-bearing route remounts
  // AutoRefresh with its routeKey (same-interval navigations would otherwise
  // keep the old interval phase). A hard load and a return to data at least
  // 30s old get the 2.5s arrival tick; a first SPA visit, fetched from the
  // origin during the navigation, does not.
  return <AutoRefresh key={pathname} routeKey={pathname ?? undefined} intervalMs={intervalMs} />;
}

function refreshIntervalForPath(rawPathname: string | null): number | null {
  // Locale-stripped so the interval is chosen identically on the server
  // prerender and in the browser. See lib/public-path.ts.
  const pathname = toPublicPathname(rawPathname);
  if (!pathname) return null;

  if (
    pathname === '/' ||
    pathname === '/favorites' ||
    pathname === '/channels' ||
    // Only the two moving tabs of the unified browse page. The Past tab
    // (`/streams`, `/streams/past`) is an archive: it does not change per
    // minute, and every tick would be a full serverless render of a
    // 36-card page plus the sidebar re-prefetch fan-out for nothing.
    pathname === '/streams/live' ||
    pathname === '/streams/upcoming' ||
    pathname.startsWith('/channel/')
  ) {
    return FAST_REFRESH_MS;
  }

  // /watch/ pages intentionally skip the periodic router.refresh: the page is
  // `force-dynamic`, so each refresh re-renders the whole RSC tree, and that
  // reconciliation pass was knocking the embedded YouTube live player back to
  // its "click to play" state every ~30s. Viewer count + status already update
  // without a page refresh via <StreamLiveState>'s 15s snapshot poll, so the
  // only thing the periodic refresh added on /watch/ was a chance to re-stream
  // collaborators / related-streams — neither worth interrupting playback for.
  if (pathname.startsWith('/watch/')) return null;

  if (pathname.startsWith('/admin/streams')) {
    return STANDARD_REFRESH_MS;
  }

  return null;
}
