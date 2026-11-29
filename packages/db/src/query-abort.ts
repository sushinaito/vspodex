import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Cooperative cancellation for queries dispatched inside an async chain.
 *
 * A Promise deadline stops a caller from waiting, but it cannot release the
 * postgres.js connection the abandoned query still occupies: the web pool is
 * five connections per instance, and Supavisor's transaction mode drops the
 * `statement_timeout` startup GUC, so a stalled statement holds its backend
 * until the role default fires. A caller that owns a deadline runs its work
 * under `withQueryAbort(signal, ...)`; `withHandshakeRetry` then cancels every
 * query created in that chain the moment the signal aborts.
 *
 * Cancelling a queued query is purely client-side (postgres.js drops it
 * before it claims a connection). Cancelling an active one sends a
 * CancelRequest on a fresh socket; whether the pooler forwards it is best
 * effort, and either way the caller has already stopped waiting.
 */
const store = new AsyncLocalStorage<{ signal: AbortSignal; check?: () => void }>();

export function withQueryAbort<T>(signal: AbortSignal, run: () => Promise<T>, check?: () => void): Promise<T> {
  return store.run({ signal, check }, run);
}

export function currentQueryAbortSignal(): AbortSignal | undefined {
  const owner = store.getStore();
  // A suspended runtime may resume before overdue timers execute. Refuse a
  // late SQL dispatch based on wall time as well as the timer's signal.
  owner?.check?.();
  return owner?.signal;
}
