/**
 * Tiny structured logger that writes one JSON object per line. Plays nicely
 * with Fly.io's log shipper and the Vercel log explorer.
 */
import { readD1Failure } from './d1-failure-reader';

type Level = 'debug' | 'info' | 'warn' | 'error';

function emit(level: Level, msg: string, fields?: Record<string, unknown>) {
  const payload = { ts: new Date().toISOString(), level, msg, ...fields };
  const line = JSON.stringify(payload);
  if (level === 'error' || level === 'warn') {
    console.error(line);
  } else {
    console.log(line);
  }
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) =>
    process.env.LOG_LEVEL === 'debug' && emit('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit('warn', msg, fields),
  error: (msg: string, err?: unknown, fields?: Record<string, unknown>) => {
    emit('error', msg, { ...fields, ...describeError(err) });
  },
};

/**
 * Turn whatever was thrown into loggable fields. `String(err)` on a thrown
 * plain object prints `[object Object]` — which is exactly what the
 * sweep-clips failure logged every 30 minutes for hours while hiding the
 * actual cause. Platform adapters throw response-shaped objects, so the
 * non-Error object case is real, not defensive fiction. Serialization is
 * guarded: a circular thrown object must degrade to String(), never take the
 * logger (and the process) down.
 */
function describeError(err: unknown): Record<string, unknown> {
  if (err === undefined) return {};
  if (err instanceof Error) return { error: err.message, stack: err.stack, ...describeD1Failure(err) };
  if (typeof err === 'object' && err !== null) {
    try {
      return { error: JSON.stringify(err) };
    } catch {
      return { error: String(err) };
    }
  }
  return { error: String(err) };
}

const MAX_CAUSE_LINKS = 4;

/**
 * Where a D1 call failed, from the first error along the cause chain that
 * knows: drizzle keeps the driver error on `cause`, and the message stays the
 * same generic text whatever happened. Observation only.
 */
function describeD1Failure(err: Error): Record<string, unknown> {
  const seen = new Set<unknown>();
  let current: unknown = err;
  try {
    for (let links = 0; links <= MAX_CAUSE_LINKS && current && typeof current === 'object' && !seen.has(current); links++) {
      const receipt = readD1Failure(current);
      if (receipt) return { d1Stage: receipt.stage, d1HttpStatus: receipt.httpStatus, d1RequestId: receipt.requestId, d1Code: receipt.code };
      const { name, operation } = current as { name?: unknown; operation?: unknown };
      if (name === 'D1DeadlineError' && typeof operation === 'string') return { d1Operation: operation };
      seen.add(current);
      current = (current as { cause?: unknown }).cause;
    }
  } catch { /* A throwing accessor costs the context, never the log line. */ }
  return {};
}

/**
 * Sleep until either the signal aborts or the timeout elapses. Resolves
 * either way — it never throws on abort.
 *
 * The abort listener is detached when the timer wins: the daemon loops call
 * this on every tick with the same process-lifetime signal, so leaving them
 * attached would pile up listeners for the life of the process.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
