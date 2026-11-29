import type postgres from 'postgres';

import { isHandshakeError } from './connection-errors';
import { currentQueryAbortSignal } from './query-abort';

type Unsafe = postgres.Sql['unsafe'];
type UnsafeQuery = ReturnType<Unsafe>;

/**
 * Attach a single handshake-only retry to a postgres.js thenable.
 *
 * The retry callback must return a *new* query — reusing the rejected
 * thenable would replay the same failure. Query modifiers are the caller's
 * responsibility; `withHandshakeRetry` records and reapplies the `.values()`
 * mode Drizzle uses.
 *
 * Only CONNECT_TIMEOUT / EAUTHTIMEOUT / ECONNREFUSED retry. Those fire
 * before query dispatch, so replaying is safe for DML. Ambiguous
 * post-connect failures (ECONNRESET, EPIPE, CONNECTION_*) propagate.
 */
export function attachHandshakeRetry<T>(query: T, retry: () => T): T {
  if (typeof query !== 'object' || query === null) return query;
  const thenable = query as unknown as {
    then: (
      onfulfilled?: ((value: unknown) => unknown) | null,
      onrejected?: ((reason: unknown) => unknown) | null,
    ) => unknown;
  };
  if (typeof thenable.then !== 'function') return query;

  const origThen = thenable.then.bind(thenable);
  thenable.then = (onFulfilled, onRejected) =>
    origThen(onFulfilled, (err: unknown) => {
      if (!isHandshakeError(err)) {
        if (onRejected) return onRejected(err);
        throw err;
      }
      console.warn(
        '[db] handshake error — retrying once',
        err instanceof Error ? err.message : err,
      );
      // The deadline check can throw before retry() returns a query. Native
      // await ignores the promise returned by this thenable's then method, so
      // deliver that throw to its rejection callback instead of orphaning it.
      return Promise.resolve().then(retry).then(onFulfilled, onRejected);
    });
  return query;
}

type Cancellable = {
  cancel?: () => unknown;
  canceller?: ((query: unknown) => unknown) | null;
};

export type QueryCleanup = (promise: Promise<void>) => void;

/**
 * Cancel a postgres.js query and observe the outcome.
 *
 * `Query.cancel()` in postgres.js 3.4.5 calls its canceller and discards the
 * Promise that canceller returns. For a queued query that is fine (the work is
 * synchronous). For an active query the canceller opens a NEW socket to send
 * the CancelRequest, and if that socket is refused or reset the rejection has
 * nobody listening: an unhandled rejection from inside containment. Call the
 * canceller ourselves and attach a handler; fall back to the public method
 * for doubles that only implement `cancel()`.
 */
function cancelQuietly(query: Cancellable, keepAlive?: QueryCleanup): void {
  try {
    let outcome: unknown;
    if (typeof query.canceller === 'function') {
      const canceller = query.canceller;
      query.canceller = null;
      outcome = canceller(query);
    } else if (typeof query.cancel === 'function') {
      outcome = query.cancel();
    }
    if (outcome && typeof (outcome as PromiseLike<unknown>).then === 'function') {
      const settled = Promise.resolve(outcome).then(() => {}, () => {
        // The cancel socket failed; the caller has already stopped waiting.
      });
      // A serverless response can suspend the process before this fresh socket
      // connects. Give its already-started cleanup to the request owner, without
      // delaying the response or turning a failed cancellation into a retry.
      keepAlive?.(settled);
    }
  } catch {
    // Already settled or never dispatched; nothing to release.
  }
}
type Thenable = {
  then: (
    onfulfilled?: ((value: unknown) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null,
  ) => unknown;
};

/**
 * Cancel `query` when `signal` aborts, and drop the listener once the query
 * settles. Never calls `.then` itself: that would start execution before
 * Drizzle has chosen positional rows via `.values()`.
 *
 * A signal that is already aborted cancels immediately, so a read dispatched
 * after its caller's deadline expired never claims a connection.
 */
export function attachQueryAbort<T>(query: T, signal: AbortSignal | undefined, keepAlive?: QueryCleanup): T {
  if (!signal || typeof query !== 'object' || query === null) return query;
  const cancellable = query as Cancellable;
  if (typeof cancellable.cancel !== 'function' && typeof cancellable.canceller !== 'function') return query;
  const cancel = () => cancelQuietly(cancellable, keepAlive);
  if (signal.aborted) {
    cancel();
    return query;
  }
  signal.addEventListener('abort', cancel, { once: true });
  const thenable = query as unknown as Thenable;
  if (typeof thenable.then !== 'function') return query;
  const origThen = thenable.then.bind(thenable);
  const release = () => signal.removeEventListener('abort', cancel);
  thenable.then = (onFulfilled, onRejected) =>
    origThen(
      (value: unknown) => {
        release();
        return onFulfilled ? onFulfilled(value) : value;
      },
      (err: unknown) => {
        release();
        if (onRejected) return onRejected(err);
        throw err;
      },
    );
  return query;
}

/**
 * Drizzle requests positional rows with `client.unsafe(...).values()`. That
 * flag lives on one postgres.js Query instance, so a fresh retry query starts
 * in object-row mode unless we replay it explicitly.
 */
function attachUnsafeRetry(query: UnsafeQuery, retry: () => UnsafeQuery): UnsafeQuery {
  // Keeps the retry primitive usable with Promise-shaped test doubles and is
  // defensive if postgres.js ever returns a non-query thenable here.
  if (typeof query.values !== 'function') return attachHandshakeRetry(query, retry);

  let valuesRequested = false;
  const originalValues = query.values.bind(query);
  query.values = (() => {
    valuesRequested = true;
    return originalValues();
  }) as UnsafeQuery['values'];

  return attachHandshakeRetry(query, () => {
    const next = retry();
    return (valuesRequested ? next.values() : next) as unknown as UnsafeQuery;
  });
}

/**
 * Wrap `sql.unsafe` so every Drizzle query gets one retry on a
 * pre-dispatch handshake failure, and cancels itself when the caller's
 * `withQueryAbort` signal fires. Call sites that do not go through
 * `cachedQuery` (search, notes, watch-history, route handlers) were
 * previously exposed to a raw CONNECT_TIMEOUT bubbling into Sentry.
 *
 * This is not a general write retry. Post-connect transport errors
 * still fail the statement so a committed INSERT cannot be replayed.
 */
export function withHandshakeRetry(sql: postgres.Sql, keepAlive?: QueryCleanup): postgres.Sql {
  const originalUnsafe = sql.unsafe.bind(sql) as Unsafe;
  sql.unsafe = ((
    query: string,
    parameters?: Parameters<Unsafe>[1],
    queryOptions?: Parameters<Unsafe>[2],
  ) => {
    // Read the signal per attempt so a handshake retry created later in the
    // same chain is cancellable too.
    const run = () => {
      const signal = currentQueryAbortSignal();
      return attachQueryAbort(originalUnsafe(query, parameters, queryOptions), signal, keepAlive);
    };
    return attachUnsafeRetry(run(), run);
  }) as Unsafe;
  wrapTransactionEntry(sql as unknown as ScopeClient, 'begin', keepAlive);
  return sql;
}

type ScopeClient = {
  unsafe: Unsafe;
  begin?: (...args: unknown[]) => unknown;
  savepoint?: (...args: unknown[]) => unknown;
};

/** postgres.js creates a fresh client for each transaction/savepoint. Drizzle
 * uses that client's unsafe(), so the outer-client wrapper cannot cancel it.
 * Do not retry statements inside an already-open transaction. The driver's
 * internal tagged-template rollback/commit remains unwrapped for cleanup.
 */
function wrapTransactionEntry(client: ScopeClient, method: 'begin' | 'savepoint', keepAlive?: QueryCleanup) {
  const original = client[method]?.bind(client);
  if (!original) return;
  client[method] = (...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = async (scoped: ScopeClient) => {
        currentQueryAbortSignal()?.throwIfAborted();
        const unsafe = scoped.unsafe.bind(scoped) as Unsafe;
        scoped.unsafe = ((...parameters: Parameters<Unsafe>) => {
          const signal = currentQueryAbortSignal();
          return attachQueryAbort(unsafe(...parameters), signal, keepAlive);
        }) as Unsafe;
        wrapTransactionEntry(scoped, 'savepoint', keepAlive);
        const result = callback(scoped);
        const value = await (Array.isArray(result) ? Promise.all(result) : result);
        // A callback can finish after cancellation without dispatching another
        // query. Refuse the commit too; driver-owned rollback can still run.
        currentQueryAbortSignal()?.throwIfAborted();
        return value;
      };
    }
    return original(...args);
  };
}
