/**
 * postgres.js reports transport failures via `code` / `errno` rather than
 * subclasses.
 *
 * Handshake codes are proven to fire before query dispatch (dial + auth).
 * Retrying those is safe even for INSERT/UPDATE: PostgreSQL has not seen
 * the statement. Post-connect codes (reset, pipe, idle teardown) are
 * ambiguous — the server may already have committed — and must not be
 * retried globally.
 *
 * Query-level errors (bad SQL, statement timeout, constraints) are
 * deliberately absent from both sets.
 */
export const HANDSHAKE_ERROR_CODES = new Set([
  'CONNECT_TIMEOUT',
  'EAUTHTIMEOUT',
  'ECONNREFUSED',
]);

export const CONNECTION_ERROR_CODES = new Set([
  ...HANDSHAKE_ERROR_CODES,
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
]);

/**
 * Drizzle 0.45 wraps every postgres.js failure as `DrizzleQueryError`
 * (`Failed query: <sql>`), storing the driver error on `cause`. Sentry
 * groups JAVASCRIPT-NEXTJS-7 on that wrapper message; the handshake
 * codes live one level down. Walk a short chain so detectors still see
 * CONNECT_TIMEOUT after the wrap. Cycle-guarded; depth 4 covers wrapper
 * + driver + one extra re-wrap (React/Next).
 */
// Sentry has a bootstrap-safe twin in apps/web/lib/sentry-shared.ts.
function walkErrorChain(err: unknown): object[] {
  const out: object[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current != null; depth++) {
    if (out.includes(current)) break;
    out.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return out;
}

function matchesCodes(err: unknown, codes: Set<string>): boolean {
  for (const node of walkErrorChain(err)) {
    const e = node as { code?: unknown; errno?: unknown };
    if (typeof e.code === 'string' && codes.has(e.code)) return true;
    if (typeof e.errno === 'string' && codes.has(e.errno)) return true;
  }
  return false;
}

export function isHandshakeError(err: unknown): boolean {
  if (matchesCodes(err, HANDSHAKE_ERROR_CODES)) return true;
  if (typeof err !== 'object' || err == null) return false;
  const e = err as Record<string, unknown>;
  // Set only by our driver patch before its first ReadyForQuery. SQLSTATE
  // 08006 by itself (even with a matching message) cannot authorize replay.
  return e.postgres_js_pre_dispatch === true && e.code === '08006'
    && e.severity_local === 'FATAL'
    && e.message === '(EAUTHTIMEOUT) timeout while waiting for message';
}

export function isConnectionError(err: unknown): boolean {
  return isHandshakeError(err) || matchesCodes(err, CONNECTION_ERROR_CODES);
}
