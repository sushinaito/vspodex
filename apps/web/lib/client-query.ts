/**
 * The client-side data-access seam — the one place that knows how to debounce
 * a fetch, abort a stale one, cache its result, and keep a poll ticking only
 * while the tab is visible.
 *
 * Before this module, header-search.tsx and command-palette.tsx each carried
 * a hand-rolled copy of debounce + AbortController + a bounded result cache
 * (the palette's comment openly said it "mirrors the header-search pattern"),
 * and every poller re-implemented interval + visibility gating separately.
 * Bugs fixed here fix everywhere; callers keep only their actual concern —
 * which endpoint and what to render.
 */
import { useEffect, useRef, useState } from 'react';

// ─── Bounded result cache ────────────────────────────────────────────────────

interface QueryCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
}

/**
 * Insertion-order-bounded cache (LRU-ish): re-setting an existing key refresh
 * its recency, and at the cap the oldest entry is evicted. Module-scoped in
 * callers so re-mounts / palette re-opens are free for recent queries.
 */
export function createQueryCache<T>(max = 32): QueryCache<T> {
  const map = new Map<string, T>();
  return {
    get(key) {
      return map.get(key);
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > max) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
  };
}

// ─── Debounced + cached JSON fetch ──────────────────────────────────────────

interface DebouncedQueryOptions<T> {
  /** Cache key — usually the trimmed query. */
  key: string;
  /**
   * Resolved URL to fetch, or null to disable (no fetch, no cache read;
   * `data` resets to null). Lets callers express "query too short" inline.
   */
  href: string | null;
  /** Value used when the response is not ok or the fetch errors. */
  fallback: T;
  /** Shared across mounts; see createQueryCache. */
  cache?: QueryCache<T>;
  debounceMs?: number;
}

interface DebouncedQueryResult<T> {
  /** null while disabled or before the first result lands. */
  data: T | null;
  /** true between debounce-fire and response arrival (not during the wait). */
  loading: boolean;
}

/**
 * Debounced GET expecting JSON, with stale-request abort and an optional
 * shared cache. Cache hits resolve synchronously (no loading flash); aborted
 * requests never setState; non-ok responses and non-abort errors yield
 * `fallback` rather than throwing.
 */
export function useDebouncedJsonQuery<T>(opts: DebouncedQueryOptions<T>): DebouncedQueryResult<T> {
  const { key, href, fallback, cache, debounceMs = 90 } = opts;
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (href === null) {
      setData(null);
      setLoading(false);
      return;
    }
    const cached = cache?.get(key);
    if (cached !== undefined) {
      setData(cached);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();
    const handle = window.setTimeout(() => {
      setLoading(true);
      fetch(href, { signal: ctrl.signal })
        .then((r) => {
          // A temporary HTTP failure is not a successful empty result. Let
          // the existing error path show the fallback without caching it.
          if (!r.ok) throw new Error(`Query failed: HTTP ${r.status}`);
          return r.json() as Promise<T>;
        })
        .then((parsed) => {
          if (cancelled) return;
          cache?.set(key, parsed);
          setData(parsed);
        })
        .catch((err) => {
          if (cancelled || (err as Error).name === 'AbortError') return;
          setData(fallback);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, debounceMs);
    return () => {
      cancelled = true;
      ctrl.abort();
      window.clearTimeout(handle);
    };
    // `fallback` is expected to be a stable literal at every call site;
    // depending on it would restart the debounce every render otherwise.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, href, cache, debounceMs]);

  return { data, loading };
}

// ─── Visibility-aware polling ────────────────────────────────────────────────

interface VisibleIntervalOptions {
  /** Re-run immediately when the tab regains focus (catch up staleness). */
  catchUpOnVisible?: boolean;
  /**
   * When false, nothing runs at all — no first fetch, no ticks. Flipping to
   * true re-runs the effect, so the first fetch fires on gate-open rather
   * than one interval later.
   */
  enabled?: boolean;
  /**
   * Identity of what is being polled (e.g. a video id). Changing it restarts
   * the loop immediately — aborting the in-flight run — instead of letting the
   * old target's response land and waiting a full interval to correct. `fn`
   * lives in a ref, so without this a changed target is only picked up on the
   * next tick.
   */
  resetKey?: string;
}

/**
 * Run `fn` once on mount, then `intervalMs` after each run COMPLETES — but
 * ONLY while the tab is visible; hidden ticks are skipped (not queued), and by
 * default the next visible tick fires immediately on focus. `fn` is awaited
 * before the next tick is armed, so a slow `fn` can never overlap itself.
 * `fn` may change identity every render; the latest one is always invoked.
 *
 * `fn` receives an AbortSignal that fires when the loop tears down (unmount,
 * `enabled` going false, `resetKey` changing). Pass it to `fetch` and/or check
 * `signal.aborted` before calling setState — the hook cannot stop an in-flight
 * run on its own, so an unchecked response will commit after teardown.
 */
export function useVisibleInterval(
  fn: (signal: AbortSignal) => void | Promise<void>,
  intervalMs: number,
  opts: VisibleIntervalOptions = {},
): void {
  const { catchUpOnVisible = true, enabled = true, resetKey } = opts;
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ctrl = new AbortController();

    // Mount, timer and focus all enter the same loop. A focus event must not
    // start a second request or leave the previous timer armed behind it.
    const runIfVisible = async () => {
      if (ctrl.signal.aborted || running) return;
      clearTimeout(timer);
      running = true;
      try {
        if (document.visibilityState === 'visible') await fnRef.current(ctrl.signal);
      } catch (err) {
        if (!ctrl.signal.aborted) console.error('[useVisibleInterval]', err);
      } finally {
        running = false;
        if (!ctrl.signal.aborted) timer = setTimeout(runIfVisible, intervalMs);
      }
    };

    void runIfVisible();

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && catchUpOnVisible) {
        void runIfVisible();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      ctrl.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, catchUpOnVisible, enabled, resetKey]);
}
