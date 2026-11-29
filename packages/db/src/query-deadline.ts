import { withQueryAbort, currentQueryAbortSignal } from './query-abort';

export class QueryDeadlineError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Database operation exceeded ${timeoutMs}ms`);
    this.name = 'QueryDeadlineError';
  }
}

/** One owner for acquisition, SQL and any later steps in this operation.
 * Cache refreshes detach from individual viewers and retain their own budget.
 * Cancellation is cooperative: the driver cancels queued/active queries;
 * late continuations receive an already-aborted signal and cannot dispatch.
 */
export async function withQueryDeadline<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  opts: { signal?: AbortSignal; detached?: boolean; error?: () => Error } = {},
): Promise<T> {
  const parent = opts.detached ? undefined : opts.signal ?? currentQueryAbortSignal();
  const controller = new AbortController();
  const expiresAt = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutError: Error | undefined;
  const expire = () => {
    if (!controller.signal.aborted) {
      timeoutError ??= opts.error?.() ?? new QueryDeadlineError(timeoutMs);
      controller.abort(timeoutError);
    }
  };
  const check = () => {
    if (Date.now() >= expiresAt) expire();
    controller.signal.throwIfAborted();
  };
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  let rejectAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
    if (controller.signal.aborted) rejectAbort();
    timer = setTimeout(expire, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      withQueryAbort(controller.signal, async () => {
        check();
        const result = await run(controller.signal);
        check();
        return result;
      }, check),
      stopped,
    ]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', rejectAbort);
  }
}
