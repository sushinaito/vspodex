/**
 * One Auth budget per Supabase client.
 *
 * A per-request timeout is not enough: the Auth SDK retries a failed token
 * refresh with exponential backoff for up to 30 s (`AUTO_REFRESH_TICK_DURATION_MS`)
 * and counts an aborted fetch as retryable, so a stalled refresh under a plain
 * 8 s fetch timeout still held middleware for 33 s over four attempts. The
 * budget therefore bounds the whole operation: the caller stops waiting at the
 * deadline, the in-flight request is aborted, and every later request on the
 * same client is answered locally with a non-retryable 408 that ends the SDK's
 * loop at once. No network call happens after the budget expires.
 */
export const SUPABASE_AUTH_TIMEOUT_MS = 8_000;

/** Error code carried by the synthetic response that ends the SDK's retries. */
export const AUTH_TIMEOUT_ERROR_CODE = 'auth_timeout';

export class AuthTimeoutError extends Error {
  constructor(deadlineMs: number) {
    super(`Supabase Auth exceeded ${deadlineMs}ms`);
    this.name = 'AuthTimeoutError';
  }
}

export interface AuthBudget {
  expired: boolean;
  controller: AbortController | null;
}

const budgets = new WeakMap<object, AuthBudget>();

function timedOutResponse(deadlineMs: number): Response {
  return new Response(
    JSON.stringify({ error_code: AUTH_TIMEOUT_ERROR_CODE, msg: `Supabase Auth exceeded ${deadlineMs}ms` }),
    { status: 408, headers: { 'content-type': 'application/json' } },
  );
}

function combine(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) return signals[0]!;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  // Runtimes without AbortSignal.any keep the per-request timeout; the budget
  // still stops the caller and refuses later attempts.
  return signals[0]!;
}

/**
 * A fetch for one client. Every request carries its own timeout and the
 * budget's abort signal; after the budget expires it never touches the network.
 */
export function createAuthBudget(deadlineMs: number = SUPABASE_AUTH_TIMEOUT_MS): {
  budget: AuthBudget;
  fetch: typeof fetch;
} {
  const budget: AuthBudget = { expired: false, controller: null };
  const boundedFetch: typeof fetch = (input, init) => {
    if (budget.expired) return Promise.resolve(timedOutResponse(deadlineMs));
    const signals = [AbortSignal.timeout(deadlineMs)];
    if (budget.controller) signals.push(budget.controller.signal);
    if (init?.signal) signals.push(init.signal);
    return fetch(input, { ...init, signal: combine(signals) });
  };
  return { budget, fetch: boundedFetch };
}

export function registerAuthBudget(client: object, budget: AuthBudget): void {
  budgets.set(client, budget);
}

export interface BoundAuthCallOptions {
  deadlineMs?: number;
  /**
   * An outer deadline that already owns the diagnostic (a server action's).
   * When it aborts, the Auth operation stops the same way but logs nothing.
   */
  signal?: AbortSignal;
}

/**
 * Run one Auth operation on `client` under its budget. Rejects with
 * `AuthTimeoutError` at the deadline; the SDK's own follow-up attempts are
 * refused from then on. One `[supabase-auth:timeout]` warn per expiry when
 * this is the operative bound.
 */
export async function boundAuthCall<T>(
  client: object,
  work: () => Promise<T>,
  opts: BoundAuthCallOptions = {},
): Promise<T> {
  const deadlineMs = opts.deadlineMs ?? SUPABASE_AUTH_TIMEOUT_MS;
  const budget = budgets.get(client);
  const controller = new AbortController();
  if (budget) budget.controller = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onOuterAbort: (() => void) | undefined;
  const expire = (reason: 'deadline' | 'outer'): AuthTimeoutError => {
    const error = new AuthTimeoutError(deadlineMs);
    if (budget) budget.expired = true;
    controller.abort(error);
    if (reason === 'deadline') console.warn('[supabase-auth:timeout]', { deadlineMs });
    return error;
  };
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expire('deadline')), deadlineMs);
    timer.unref?.();
    if (opts.signal) {
      if (opts.signal.aborted) {
        reject(expire('outer'));
        return;
      }
      onOuterAbort = () => reject(expire('outer'));
      opts.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
    if (opts.signal && onOuterAbort) opts.signal.removeEventListener('abort', onOuterAbort);
    if (budget && budget.controller === controller) budget.controller = null;
  }
}
