import { withQueryAbort } from '@tsukimi/db';

export const ACTION_DEADLINE_MS = 8_000;

export class ActionTimeoutError extends Error {
  constructor(label: string, deadlineMs: number) {
    super(`Action ${label} exceeded ${deadlineMs}ms`);
    this.name = 'ActionTimeoutError';
  }
}

export interface ActionDeadline {
  /** Aborts when the budget expires; queries dispatched under it cancel themselves. */
  readonly signal: AbortSignal;
  /** True once the budget expired, whether the timer or a late check noticed first. */
  readonly expired: boolean;
  /**
   * Run one awaited step. Throws the timeout before starting when the budget
   * is already spent (a late Auth answer must not dispatch the next read) and
   * after finishing when the step overran (the caller already has its timeout).
   */
  phase<T>(label: string, run: () => PromiseLike<T>): Promise<T>;
}

export interface ActionDeadlineOptions {
  deadlineMs?: number;
}

/**
 * Bound the foreground wait of a server action to one total budget.
 *
 * Callers turn the rejection into a value before returning to the client: a
 * thrown timeout is an HTTP 500, an error-level Next.js log line and a Sentry
 * candidate, none of which designed containment should cost. The abort signal
 * is shared with `@tsukimi/db`, so the abandoned query does not keep one of the
 * five pool connections; Auth HTTP calls are bounded separately by the
 * Supabase client's fetch timeout.
 *
 * Two clocks decide expiry on purpose. The timer rejects the caller on the
 * event loop's millisecond clock and marks the budget spent; `phase()` also
 * compares `performance.now()` so a step that lands after the budget but
 * before the timer callback runs is still refused. Neither cancels SQL by
 * itself; the abort signal does that.
 */
export async function withActionDeadline<T>(
  label: string,
  run: (deadline: ActionDeadline) => Promise<T>,
  opts: ActionDeadlineOptions = {},
): Promise<T> {
  const deadlineMs = opts.deadlineMs ?? ACTION_DEADLINE_MS;
  const startedAt = performance.now();
  const expiresAt = startedAt + deadlineMs;
  const controller = new AbortController();
  let phase = 'start';
  let phaseStartedAt = startedAt;
  let error: ActionTimeoutError | undefined;

  const expire = (): ActionTimeoutError => {
    if (!error) {
      error = new ActionTimeoutError(label, deadlineMs);
      const now = performance.now();
      // Fixed labels and durations only. Never identity, cookies, parameters
      // or the underlying exception.
      console.warn('[action-deadline:timeout]', {
        action: label,
        phase,
        elapsedMs: Math.round(now - startedAt),
        phaseElapsedMs: Math.round(now - phaseStartedAt),
        deadlineMs,
      });
      controller.abort(error);
    }
    return error;
  };
  const check = () => {
    if (error || performance.now() >= expiresAt) throw expire();
  };

  const deadline: ActionDeadline = {
    signal: controller.signal,
    get expired() {
      return error !== undefined;
    },
    async phase(next, step) {
      check();
      phase = next;
      phaseStartedAt = performance.now();
      const result = await step();
      check();
      return result;
    },
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expire()), deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      withQueryAbort(controller.signal, async () => {
        const result = await run(deadline);
        check();
        return result;
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
