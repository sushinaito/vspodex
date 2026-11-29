/**
 * `unstable_cache` with a five-second cache-lookup escape hatch.
 *
 * The cache has historically hung without starting its callback (see
 * docs/agent-context/nested_unstable_cache_hangs_render.md). Keep the direct
 * fallback, but never start a second copy of a callback already in progress.
 * A six-second read should cost one read and six seconds, not two and eleven.
 *
 * Each invocation owns one memoized attempt. This is NOT a process-wide result
 * cache: unrelated requests, arguments and authorization contexts never share
 * this promise. Even a cache callback that starts after the fallback reuses it.
 * Callback failures propagate; the driver already owns the single safe
 * pre-dispatch handshake retry. Only cache failures BEFORE the callback starts
 * may fall through to a direct attempt.
 *
 * Each fill owns a ten-second SQL cancellation budget, independent of any
 * foreground viewer. A stale response cannot abandon an unbounded refresh,
 * and one viewer timing out cannot cancel another viewer’s shared fill.
 *
 * A fill is retained until the cache has stored its result, not only until
 * its read returns. Next hands a request's pending cache writes to waitUntil
 * once, when the shell starts streaming (never on an RSC request); a query
 * under [locale]/loading.tsx starts later, so on Workers its stale refresh
 * wrote nothing and /clips served one entry for 18 hours (Oct 18–19).
 */
import { isConnectionError, waitUntil, withQueryDeadline, withNativeStorageWork } from '@tsukimi/db';
import { unstable_cache } from 'next/cache';
import { workAsyncStorage } from 'next/dist/server/app-render/work-async-storage.external';
import { currentNativeWebContext, trackNativeWork } from '@/lib/db/native-web-context';

const SOFT_DEADLINE_MS = 5_000;
const FILL_BUDGET_MS = 10_000;
const MISSED = Symbol('cachedQuery.deadline');
const ignore = () => {};

/**
 * Settles once `lookup` has and every cache write pending in the request has,
 * or after the fill budget. The lookup goes first: Next queues a miss's write
 * only after the callback returns, just before the lookup resolves.
 */
function cacheWritesSettled(lookup: () => Promise<unknown> | undefined, store: { pendingRevalidates?: Record<string, Promise<unknown>> } | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => { timer = setTimeout(resolve, FILL_BUDGET_MS); });
  const writes = Promise.resolve(lookup()).then(ignore, ignore)
    .then(() => Promise.allSettled(Object.values(store?.pendingRevalidates ?? {})));
  return Promise.race([writes.then(ignore), budget]).finally(() => clearTimeout(timer));
}

/** A cached answer plus this invocation's own refresh (see cachedQueryWithFill). */
export interface CachedWithFill<T> {
  value: T;
  /**
   * This invocation's single callback attempt (memoized; detached,
   * deadline-bounded and retained). When the cache started it for a stale
   * answer, the cache stores its result separately; otherwise calling fill()
   * starts it as a direct attempt that does not itself update the cache.
   * Resolving fill() is not a cache-publication barrier, and attempts are not
   * shared across invocations (even two in one request, when the first's
   * refresh is still pending, may each run one).
   */
  fill: () => Promise<T>;
}

// Generic over the whole function type so defaulted parameters stay optional.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function cachedInvoker<F extends (...args: any[]) => Promise<unknown>>(
  cb: F,
  keyParts: string[],
  opts: { revalidate?: number | false; tags?: string[] },
): (...args: Parameters<F>) => Promise<CachedWithFill<unknown>> {
  // Next normally includes the callback source in its cache identity. The
  // wrapper below has identical source for every query, so retain the ORIGINAL
  // source explicitly. Compute it once, not on every read. Arguments are still
  // keyed by Next; TTLs and tags are unchanged.
  const cacheKeyParts = [cb.toString(), ...keyParts];
  return async (...args: Parameters<F>): Promise<CachedWithFill<unknown>> => {
    const native = currentNativeWebContext();
    const workStore = workAsyncStorage.getStore();
    const scopedKeyParts = native
      ? [...cacheKeyParts, 'native-web-d1', native.options.namespace] : cacheKeyParts;
    let attempt: Promise<unknown> | undefined;
    let lookup: Promise<unknown> | undefined;
    const runOnce = (...values: Parameters<F>): Promise<unknown> => {
      if (!attempt) {
        // A D1 request's ledger settle waits for the whole fill, not only its
        // statement in flight (search-budget.ts). Nothing on PostgreSQL.
        attempt = trackNativeWork(() => withNativeStorageWork(() => withQueryDeadline(10_000, async () => {
          if (currentNativeWebContext() !== native) throw new Error('Cache fill storage scope changed');
          const result = await cb(...values);
          // A caller that catches an unsupported PG read cannot cache its fallback.
          currentNativeWebContext();
          return result;
        }, { detached: true })));
        // A stale cache response may finish before its fill. Retain the whole
        // existing attempt so its SQL and deadline run before serverless idle
        // suspension; retaining only cancellation starts too late for that.
        // Then retain the cache write a result feeds (see the header); a failed
        // read feeds none. Observe failure here while preserving rejection for
        // Next/the caller.
        waitUntil(attempt.then(() => cacheWritesSettled(() => lookup, workStore), ignore));
      }
      return attempt;
    };
    const cached = unstable_cache(runOnce, scopedKeyParts, opts);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof MISSED>((resolve) => {
      timer = setTimeout(() => resolve(MISSED), SOFT_DEADLINE_MS);
      timer.unref?.();
    });
    const fill = () => runOnce(...args);
    try {
      try {
        lookup = cached(...args);
        const result = await Promise.race([lookup, deadline]);
        if (result !== MISSED) return { value: result, fill };
        console.warn(
          `[cachedQuery] soft deadline ${SOFT_DEADLINE_MS}ms hit for "${keyParts.join('/')}" — ${attempt ? 'reusing started read' : 'bypassing data cache for this call'}`,
        );
      } catch (err) {
        if (attempt || !isConnectionError(err)) throw err;
        console.warn(
          `[cachedQuery] connection error from cache path for "${keyParts.join('/')}" — bypassing data cache for this call`,
          err instanceof Error ? err.message : err,
        );
      }
      return { value: await runOnce(...args), fill };
    } finally {
      clearTimeout(timer);
    }
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function cachedQuery<F extends (...args: any[]) => Promise<unknown>>(
  cb: F,
  keyParts: string[],
  opts: { revalidate?: number | false; tags?: string[] },
): F {
  const invoke = cachedInvoker(cb, keyParts, opts);
  return (async (...args: Parameters<F>) => (await invoke(...args)).value) as F;
}

/**
 * cachedQuery that also hands back the invocation's refresh, for a caller
 * that cannot use an answer past some age: unstable_cache answers a stale
 * entry at once, however old, while it refreshes in the background. Waiting
 * on `fill` (bounded by the caller) shares that refresh in the ordinary
 * stale-entry case; see CachedWithFill.fill for the exceptions.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function cachedQueryWithFill<F extends (...args: any[]) => Promise<unknown>>(
  cb: F,
  keyParts: string[],
  opts: { revalidate?: number | false; tags?: string[] },
): (...args: Parameters<F>) => Promise<CachedWithFill<Awaited<ReturnType<F>>>> {
  return cachedInvoker(cb, keyParts, opts) as (...args: Parameters<F>) => Promise<CachedWithFill<Awaited<ReturnType<F>>>>;
}
