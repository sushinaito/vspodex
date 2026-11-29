/** One fetch/body budget inside the existing serialized polling loop.
 * Abort transport and discard late results even if a transport ignores abort.
 * Recovery waits for the next normal interval; no immediate retry loop.
 */
export async function withRefreshDeadline<T>(
  owner: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 9_000,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(owner.reason);
  owner.addEventListener('abort', abort, { once: true });
  if (owner.aborted) abort();
  let rejectAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener('abort', rejectAbort, { once: true });
    if (controller.signal.aborted) rejectAbort();
  });
  const timer = setTimeout(() => controller.abort(new Error('Refresh deadline exceeded')), timeoutMs);
  try {
    return await Promise.race([
      Promise.resolve().then(async () => {
        controller.signal.throwIfAborted();
        const result = await run(controller.signal);
        controller.signal.throwIfAborted();
        return result;
      }),
      cancelled,
    ]);
  } finally {
    clearTimeout(timer);
    owner.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', rejectAbort);
  }
}
