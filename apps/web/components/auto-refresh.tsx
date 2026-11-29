'use client';

import { startTransition, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';

interface Props {
  /** Poll interval in ms while the viewer is active. Default 60s. */
  intervalMs?: number;
  /** Route identity for tracking when this view's data was last fetched in this tab. */
  routeKey?: string;
}

const SCROLL_IDLE_MS = 1200;

/**
 * First refresh after a route arrives on screen with data that may be old.
 * Two arrivals qualify (commit 6ba6f413 introduced the tick for both):
 *
 * - A hard load. The HTML can be the shared TEMP-UNCACHE response-cache
 *   object, up to `SHARED_HTML_MAX_AGE_MS` old, and its data can predate a
 *   go-live or an end. The refresh's `rsc: 1` request bypasses that cache.
 * - A return to a route whose data was fetched `ARRIVAL_STALE_AFTER_MS` or
 *   more ago. Back/forward navigation replays the client router cache.
 *
 * A first SPA visit to a route skips it. Every stream route is force-dynamic
 * with a loading boundary, and nothing issues a Full prefetch (links are
 * `prefetch={false}` or auto; `HoverableLink` calls `router.prefetch` with
 * the default AUTO kind). Next 16 therefore prefetches only up to the
 * loading boundary and fetches the page data from the origin at navigation
 * time (`rsc: 1`, a response-cache BYPASS). Recheck this if a link gains
 * `prefetch={true}`, a route loses its loading boundary, Next's prefetching
 * changes on an upgrade, or `staleTimes.dynamic` is raised.
 */
const ARRIVAL_REFRESH_MS = 2500;
const ARRIVAL_STALE_AFTER_MS = 30_000;
/**
 * Oldest a hard-loaded document's data can be: the 60s s-maxage of the
 * TEMP-UNCACHE public families (`lib/cdn-temp-uncache-headers.mjs`), which
 * `cloudflare/response-cache.mjs` serves without revalidating.
 */
const SHARED_HTML_MAX_AGE_MS = 60_000;
const MAX_TRACKED_ROUTES = 64;

/**
 * When each route's on-screen data was fetched, per browser document: about
 * mount time for a first SPA visit (Next fetched it during the navigation),
 * mount time minus `SHARED_HTML_MAX_AGE_MS` for a hard load (the earliest the
 * HTML's data can date from), and the start of each `router.refresh()`. An
 * arrival refresh that is cancelled before it runs records nothing.
 * Module-scoped so it survives `[locale]` ↔ `(account)` AppChrome remounts.
 */
const routeFetchedAt = new Map<string, number>();
/** Set by the first AutoRefresh mount in this document; later mounts are SPA. */
let documentLoadSeen = false;

/**
 * Back/Forward fires `popstate` before Next renders the restored entry, which
 * it can paint from the client router cache. A restored route missing from
 * `routeFetchedAt` (evicted by the 64-entry bound) has data of unknown age, so
 * it must not pass for a freshly fetched first SPA visit. The mark records the
 * traversal's destination path and counts only for a mount of that route; the
 * next mount consumes it either way, and it expires after
 * `HISTORY_RESTORE_WINDOW_MS`, so a popstate to a page without AutoRefresh
 * (e.g. Back to /watch) cannot mark a later push navigation elsewhere.
 */
const HISTORY_RESTORE_WINDOW_MS = 10_000;
let lastHistoryTraversal: { at: number; path: string } | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    lastHistoryTraversal = { at: Date.now(), path: window.location.pathname };
  });
}

function rememberRouteFetchedAt(routeKey: string, at: number): void {
  routeFetchedAt.delete(routeKey);
  routeFetchedAt.set(routeKey, at);
  if (routeFetchedAt.size > MAX_TRACKED_ROUTES) {
    const oldest = routeFetchedAt.keys().next().value;
    if (oldest !== undefined) routeFetchedAt.delete(oldest);
  }
}

function decodedPathname(pathname: string): string {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

/**
 * Whether this first mount is the route the browser hard-loaded. Unknown
 * (no Navigation Timing entry) counts as a hard load: an extra refresh is
 * cheaper than leaving cached HTML on screen.
 */
function isDocumentLoadRoute(routeKey: string): boolean {
  let loadedUrl: string | undefined;
  try {
    loadedUrl = window.performance.getEntriesByType('navigation')[0]?.name;
  } catch {
    loadedUrl = undefined;
  }
  if (!loadedUrl) return true;
  try {
    return decodedPathname(new URL(loadedUrl).pathname) === decodedPathname(routeKey);
  } catch {
    return true;
  }
}

/** Test-only reset for the module-scoped freshness tracker. */
export function resetAutoRefreshStateForTests(): void {
  routeFetchedAt.clear();
  documentLoadSeen = false;
  lastHistoryTraversal = null;
}

/**
 * Idle backoff. A tab parked on a second monitor stays `visible` forever, so
 * the visibility gate below never pauses it — and every tick re-renders the
 * route server-side AND (because `router.refresh()` purges the client router
 * cache) re-prefetches every nav link, a serverless render per link per tick
 * around the clock. That parked-tab loop was the dominant source of the
 * 2026-08 Vercel Fluid CPU overage. After IDLE_AFTER_MS without any input,
 * refreshes stretch to IDLE_INTERVAL_MS; the first input after a parked
 * stretch refreshes immediately if a tick was skipped, so a returning viewer
 * is never left reading stale data for long.
 */
const IDLE_AFTER_MS = 5 * 60_000;
const IDLE_INTERVAL_MS = 5 * 60_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Triggers `router.refresh()` on an interval so server-rendered grids
 * (live now / upcoming / recently ended) pick up fresh viewer counts and
 * status changes without a full page reload. Fires an arrival refresh
 * ARRIVAL_REFRESH_MS after a hard load, or after a return to a route whose
 * data is at least `ARRIVAL_STALE_AFTER_MS` old (not after a first SPA
 * visit), then on the interval. Pauses while the tab is hidden, stretches to
 * `IDLE_INTERVAL_MS` once the viewer stops interacting (see `IDLE_AFTER_MS`),
 * and defers refresh work until scrolling is idle, avoiding mid-scroll
 * Suspense swaps and expensive repaints.
 *
 * Wrapped in `startTransition` so React keeps the existing tree visible while
 * the new RSC payload streams in. Without this, the Suspense boundaries on the
 * home page can briefly fall back to `<FeedSkeleton />` mid-refresh,
 * which exposes the body background and reads as a black flash on scroll.
 *
 * RSC-safe: this component only takes serialisable props and renders nothing.
 */
export function AutoRefresh({ intervalMs = 60_000, routeKey }: Props) {
  const router = useRouter();
  const lastScrollAt = useRef(0);
  const lastInputAt = useRef(0);
  const lastRefreshAt = useRef(0);
  const deferredRefresh = useRef<number | null>(null);

  useEffect(() => {
    const now = Date.now();
    const resolvedRouteKey =
      routeKey ?? (typeof window !== 'undefined' ? window.location.pathname : '');
    const previousFetchedAt = routeFetchedAt.get(resolvedRouteKey);
    const hardLoad =
      previousFetchedAt === undefined && !documentLoadSeen && isDocumentLoadRoute(resolvedRouteKey);
    documentLoadSeen = true;
    const traversal = lastHistoryTraversal;
    lastHistoryTraversal = null;
    const historyRestore =
      traversal !== null &&
      now - traversal.at < HISTORY_RESTORE_WINDOW_MS &&
      decodedPathname(traversal.path) === decodedPathname(resolvedRouteKey);

    // First mount for this route in this tab: record when its data was
    // fetched so later returns know its age. A hard load's HTML can be the
    // shared cached copy, so assume the oldest it can be; a Back/Forward
    // restore of an untracked route has data of unknown age, so treat it as
    // stale; a first SPA visit was fetched from the origin during the
    // navigation. A stale return records nothing until `router.refresh()`
    // actually runs, so a cancelled arrival never masks stale data.
    const fetchedAt =
      previousFetchedAt ??
      (hardLoad
        ? now - SHARED_HTML_MAX_AGE_MS
        : historyRestore
          ? now - ARRIVAL_STALE_AFTER_MS
          : now);
    if (previousFetchedAt === undefined) rememberRouteFetchedAt(resolvedRouteKey, fetchedAt);
    const shouldArrivalRefresh = now - fetchedAt >= ARRIVAL_STALE_AFTER_MS;

    lastInputAt.current = now;
    lastRefreshAt.current = fetchedAt;

    let arrivalTimer: ReturnType<typeof setTimeout> | null = null;
    const clearArrivalTimer = () => {
      if (arrivalTimer === null) return;
      clearTimeout(arrivalTimer);
      arrivalTimer = null;
    };

    const clearDeferredRefresh = () => {
      if (deferredRefresh.current == null) return;
      window.clearTimeout(deferredRefresh.current);
      deferredRefresh.current = null;
    };

    const refreshWhenScrollIdle = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      clearArrivalTimer();

      const elapsedSinceScroll = Date.now() - lastScrollAt.current;
      if (elapsedSinceScroll < SCROLL_IDLE_MS) {
        clearDeferredRefresh();
        deferredRefresh.current = window.setTimeout(
          refreshWhenScrollIdle,
          SCROLL_IDLE_MS - elapsedSinceScroll,
        );
        return;
      }

      clearDeferredRefresh();
      const refreshedAt = Date.now();
      lastRefreshAt.current = refreshedAt;
      rememberRouteFetchedAt(resolvedRouteKey, refreshedAt);
      startTransition(() => router.refresh());
    };

    const tick = () => {
      const current = Date.now();
      const parked = current - lastInputAt.current >= IDLE_AFTER_MS;
      if (parked && current - lastRefreshAt.current < IDLE_INTERVAL_MS) return;
      refreshWhenScrollIdle();
    };

    const onInput = () => {
      const current = Date.now();
      const wasParked = current - lastInputAt.current >= IDLE_AFTER_MS;
      lastInputAt.current = current;
      // Catch up once on the first input after a parked stretch — but only if
      // the regular cadence actually skipped a tick, so a mouse jiggle right
      // after a refresh doesn't double it.
      if (wasParked && current - lastRefreshAt.current >= intervalMs) tick();
    };

    if (shouldArrivalRefresh) {
      arrivalTimer = setTimeout(tick, ARRIVAL_REFRESH_MS);
    }
    const timer = setInterval(tick, intervalMs);
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      // Fronting the tab is input, and ticks were skipped while hidden —
      // refresh right away so the viewer isn't shown pre-hide data.
      lastInputAt.current = Date.now();
      tick();
    };
    const onScroll = () => {
      lastScrollAt.current = Date.now();
      lastInputAt.current = Date.now();
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('scroll', onScroll, { passive: true });
    for (const ev of INPUT_EVENTS) window.addEventListener(ev, onInput, { passive: true });

    return () => {
      clearArrivalTimer();
      clearInterval(timer);
      clearDeferredRefresh();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('scroll', onScroll);
      for (const ev of INPUT_EVENTS) window.removeEventListener(ev, onInput);
    };
  }, [router, intervalMs, routeKey]);

  return null;
}
