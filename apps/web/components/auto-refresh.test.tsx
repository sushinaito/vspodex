// @vitest-environment jsdom
/**
 * Regression tests for `AutoRefresh` and `StreamStatusRefresh`.
 *
 * Failure modes covered:
 * 1. A hard load paints HTML that can come from the shared 60s TEMP-UNCACHE
 *    response-cache object, so it may be up to ~60s old (6ba6f413).
 *    Expected: the hard load schedules the 2.5s arrival refresh, then the 60s interval runs.
 * 2. A hard load whose arrival refresh is cancelled (the viewer leaves within 2.5s) must not
 *    count as fresh: the HTML's data may predate the mount by up to 60s.
 *    Expected: a quick SPA return still refreshes.
 * 3. First SPA navigation to a previously unvisited stream route double-fetches at 2.5s. All
 *    stream routes are force-dynamic with a loading boundary and nothing issues a Full prefetch,
 *    so Next fetches the page data from the origin (`rsc: 1`, response-cache BYPASS) at
 *    navigation time.
 *    Expected: no 2.5s refresh on a first SPA visit; waits for the 60s interval.
 * 4. Returning via SPA navigation to a route whose data was fetched <30s ago double-fetches.
 *    Expected: no 2.5s arrival refresh while age < 30s.
 * 5. Returning via SPA navigation to a route whose data was fetched >=30s ago leaves stale
 *    client-router-cache data on screen for up to 60s.
 *    Expected: fires one arrival `router.refresh()` at 2.5s and records the new fetch time.
 * 6. Navigating away before a scheduled stale arrival refresh fires marks the route fresh.
 *    Expected: unmounting before 2.5s does NOT update freshness, so a quick return still refreshes.
 * 7. Tab-focus (`visibilitychange` -> `visible`), 60s interval, 5-min idle backoff, and scroll
 *    deferral regress.
 *    Expected: all existing refresh behaviors continue to hold.
 * 8. Back/Forward restores a route from the client router cache after its fetch time was evicted
 *    from the 64-entry map (Pro review round 1), so it looks like a fresh first SPA visit.
 *    Expected: a restore (popstate to this route just before the mount) of an untracked route
 *    refreshes at 2.5s; a popstate to another route (Back to /watch, Pro round 2) or one more
 *    than 10s old does not mark a push navigation.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  refresh: vi.fn(),
  pathname: '/',
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: nav.refresh }),
  usePathname: () => nav.pathname,
}));

import { AutoRefresh, resetAutoRefreshStateForTests } from './auto-refresh';
import { StreamStatusRefresh } from './stream-status-refresh';

let node: HTMLDivElement;
let root: Root;

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

/** The URL this test document was "hard loaded" at (PerformanceNavigationTiming.name). */
function setDocumentLoadUrl(url: string | null) {
  Object.defineProperty(window.performance, 'getEntriesByType', {
    configurable: true,
    value: (type: string) => (type === 'navigation' && url !== null ? [{ name: url }] : []),
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-22T06:00:00Z'));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  nav.refresh.mockReset();
  nav.pathname = '/';
  setDocumentLoadUrl('https://www.vspodex.app/');
  resetAutoRefreshStateForTests();
  setVisibility('visible');
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.useRealTimers();
});

describe('AutoRefresh arrival gating and polling cadence', () => {
  it('schedules the 2.5s arrival refresh on an initial hard load, then ticks at 60s', async () => {
    await act(async () => {
      root.render(<AutoRefresh routeKey="/" intervalMs={60_000} />);
    });

    await advance(2_499);
    expect(nav.refresh).not.toHaveBeenCalled();
    await advance(1);
    expect(nav.refresh).toHaveBeenCalledTimes(1);

    await advance(57_500);
    expect(nav.refresh).toHaveBeenCalledTimes(2);
  });

  it('treats the first mount as a hard load when the document URL is unknown', async () => {
    setDocumentLoadUrl(null);
    await act(async () => {
      root.render(<AutoRefresh routeKey="/channels" intervalMs={60_000} />);
    });
    await advance(2_500);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not count a hard load whose arrival refresh was cancelled as fresh', async () => {
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    // Leave within 1s, before the hard-load arrival refresh runs.
    await advance(1_000);
    await act(async () => {
      root.render(null);
    });
    await advance(4_000);
    expect(nav.refresh).not.toHaveBeenCalled();

    // Return at t=5s: the cached HTML's data may be ~65s old, so refresh.
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await advance(2_500);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not refresh on a first SPA visit after a hard load on a page without AutoRefresh', async () => {
    // Hard load on /watch (no AutoRefresh), then SPA navigation to `/`.
    setDocumentLoadUrl('https://www.vspodex.app/watch/youtube/abcdefghijk');
    await act(async () => {
      root.render(<AutoRefresh routeKey="/" intervalMs={60_000} />);
    });
    await advance(59_999);
    expect(nav.refresh).not.toHaveBeenCalled();
    await advance(1);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes a Back/Forward restore of a route whose fetch time was evicted from the bounded map', async () => {
    // Pro review round 1: Back can repaint a route from the client router cache. If its entry
    // was evicted, the mount must not be mistaken for a freshly fetched first SPA visit.
    setDocumentLoadUrl('https://www.vspodex.app/watch/youtube/abcdefghijk');
    await act(async () => {
      root.render(<AutoRefresh key="/a" routeKey="/a" intervalMs={60_000} />);
    });
    await advance(1_000);
    // Visit 64 other stream routes, evicting `/a` from the 64-entry map.
    for (let i = 0; i < 64; i += 1) {
      await act(async () => {
        root.render(<AutoRefresh key={`/r${i}`} routeKey={`/r${i}`} intervalMs={60_000} />);
      });
    }
    await advance(35_000);
    expect(nav.refresh).not.toHaveBeenCalled();

    // Back to `/a`: the URL changes, then the browser fires popstate before Next renders it.
    window.history.replaceState(null, '', '/a');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await act(async () => {
      root.render(<AutoRefresh key="/a" routeKey="/a" intervalMs={60_000} />);
    });
    await advance(2_499);
    expect(nav.refresh).not.toHaveBeenCalled();
    await advance(1);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not treat a push navigation to another route right after Back to /watch as a history restore', async () => {
    // Pro review round 2: Back to /watch (no AutoRefresh) leaves an unconsumed marker; a push
    // navigation to a never-visited stream route 2s later is a fresh first SPA visit.
    setDocumentLoadUrl('https://www.vspodex.app/watch/youtube/abcdefghijk');
    window.history.replaceState(null, '', '/watch/youtube/abcdefghijk');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await advance(2_000);
    window.history.replaceState(null, '', '/channels');
    await act(async () => {
      root.render(<AutoRefresh key="/channels" routeKey="/channels" intervalMs={60_000} />);
    });
    await advance(59_999);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('does not treat a push navigation long after a stray popstate as a history restore', async () => {
    setDocumentLoadUrl('https://www.vspodex.app/watch/youtube/abcdefghijk');
    // A popstate to a page without AutoRefresh (e.g. /watch), then a later push navigation.
    window.dispatchEvent(new PopStateEvent('popstate'));
    await advance(15_000);
    await act(async () => {
      root.render(<AutoRefresh key="/channels" routeKey="/channels" intervalMs={60_000} />);
    });
    await advance(59_999);
    expect(nav.refresh).not.toHaveBeenCalled();
  });

  it('does not fire an arrival refresh on first SPA navigation to a new route or a fresh (<30s) return', async () => {
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    // The hard load's own arrival refresh at t=2.5s.
    await advance(10_000);
    expect(nav.refresh).toHaveBeenCalledTimes(1);

    // Navigate to a never-visited stream route: Next just fetched it from the origin.
    await act(async () => {
      root.render(<AutoRefresh key="/channels" routeKey="/channels" intervalMs={60_000} />);
    });
    await advance(5_000);
    expect(nav.refresh).toHaveBeenCalledTimes(1);

    // Return to `/` at t=15s (12.5s after its data was fetched at t=2.5s): still fresh.
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await advance(5_000);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('fires one 2.5s arrival refresh on a stale (>=30s) SPA return and updates freshness', async () => {
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });

    // Hard-load arrival refresh at t=2.5s, then leave `/` (e.g. to `/watch/...`
    // where AutoRefresh unmounts) for 30s.
    await advance(5_000);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.render(null);
    });
    await advance(30_000);

    // Return to `/` at t=35s (data fetched at t=2.5s, age 32.5s >= 30s).
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await advance(2_499);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(nav.refresh).toHaveBeenCalledTimes(2);

    // Bounce away and return 10s later: the arrival refresh updated freshness, so no second arrival tick.
    await act(async () => {
      root.render(null);
    });
    await advance(10_000);
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await advance(5_000);
    expect(nav.refresh).toHaveBeenCalledTimes(2);
  });

  it('does not mark a stale route fresh if the user navigates away before the 2.5s arrival refresh runs', async () => {
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await act(async () => {
      root.render(null);
    });
    await advance(35_000);

    // Return at t=35s, then leave after 1s before ARRIVAL_REFRESH_MS fires.
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await advance(1_000);
    await act(async () => {
      root.render(null);
    });
    await advance(2_000);
    expect(nav.refresh).not.toHaveBeenCalled();

    // Return again at t=38s: the cancelled hard-load and return arrivals never
    // refreshed, so the route is still stale and the arrival refresh MUST fire.
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await advance(2_500);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending 2.5s arrival refresh if tab-focus visibilitychange refreshes first', async () => {
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });
    await act(async () => {
      root.render(null);
    });
    await advance(35_000);

    // Return to stale `/` at t=35s -> 2.5s arrival timer is armed for t=37.5s.
    await act(async () => {
      root.render(<AutoRefresh key="/" routeKey="/" intervalMs={60_000} />);
    });

    // At t=36s (1s later), tab hides and immediately regains focus -> immediate refresh.
    await advance(1_000);
    await act(async () => setVisibility('hidden'));
    await act(async () => setVisibility('visible'));
    expect(nav.refresh).toHaveBeenCalledTimes(1);

    // Crossing the original 2.5s arrival deadline must NOT fire a duplicate refresh.
    await advance(3_000);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it('preserves immediate tab-focus refresh, idle backoff, and scroll deferral', async () => {
    await act(async () => {
      root.render(<AutoRefresh routeKey="/" intervalMs={60_000} />);
    });

    // Hidden tab skips 60s interval ticks.
    await act(async () => setVisibility('hidden'));
    await advance(120_000);
    expect(nav.refresh).not.toHaveBeenCalled();

    // Returning to visible refreshes immediately.
    await act(async () => setVisibility('visible'));
    expect(nav.refresh).toHaveBeenCalledTimes(1);

    // Scrolling defers an interval refresh until 1200ms after last scroll.
    await advance(59_500);
    window.dispatchEvent(new Event('scroll'));
    await advance(500); // t = +60_000, only 500ms since scroll
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await advance(699);
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(nav.refresh).toHaveBeenCalledTimes(2);

    // Idle backoff: after 5 minutes with no input, ticks stretch to 5 minutes.
    await advance(5 * 60_000); // ticks at +1, +2, +3, +4 (all <5m idle), +5 (parked -> skipped because 60s since +4 < 5m)
    const countBeforeParked = nav.refresh.mock.calls.length;
    await advance(3 * 60_000);
    expect(nav.refresh).toHaveBeenCalledTimes(countBeforeParked);
    await advance(60_000); // 5m since last refresh at +4m -> idle catch-up fires
    expect(nav.refresh).toHaveBeenCalledTimes(countBeforeParked + 1);
  });

  it('StreamStatusRefresh refreshes on hard load and again on a stale SPA return from /watch', async () => {
    nav.pathname = '/';
    await act(async () => {
      root.render(<StreamStatusRefresh />);
    });
    await advance(3_000);
    expect(nav.refresh).toHaveBeenCalledTimes(1);

    // Visit /watch (StreamStatusRefresh returns null) for 35s.
    nav.pathname = '/watch/youtube/abcdefghijk';
    await act(async () => {
      root.render(<StreamStatusRefresh />);
    });
    await advance(35_000);

    // Return to `/`: stale (>=30s since t=2.5s) -> arrival refresh fires at 2.5s.
    nav.pathname = '/';
    await act(async () => {
      root.render(<StreamStatusRefresh />);
    });
    await advance(2_500);
    expect(nav.refresh).toHaveBeenCalledTimes(2);
  });
});
