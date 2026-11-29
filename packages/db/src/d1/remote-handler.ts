import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  D1_REMOTE_PATH, D1_REMOTE_BYTES, D1_REMOTE_VERSION, byteLength, validSecret, validNamespace,
  validId, validatePayload, decodeParam, remoteMac, readRemoteText, validateResult,
  validRemoteDiagnostic, type RemoteDiagnosticCode,
} from './remote-protocol';
import { CORRECTION_FENCE_SQL, CORRECTION_DEADLINE_MAX_WINDOW_MS, CORRECTION_WRITER_OWNER } from './correction-deadline';

export interface RemoteD1Environment {
  APP_DB?: Pick<AnyD1Database, 'prepare' | 'batch'>;
  D1_WORKER_ENABLED?: string;
  D1_WORKER_SECRET?: string;
  D1_WORKER_ORIGIN?: string;
  D1_WORKER_NAMESPACE?: string;
}
const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
/** Trigger messages (RAISE(ABORT, ...)) whose batches rolled back, by the fixed code each crosses as. */
const TRIGGER_DIAGNOSTICS = new Map<string, RemoteDiagnosticCode>([
  ['review_claude_settlement_denied', 'review_claude_settlement_denied'], ['review_claude_usage_denied', 'review_claude_usage_denied'],
  ['external identity unique constraint', 'external_identity_unique'], ['external_streamer_wrong_kamito_account_check', 'external_identity_blocked'],
  // A corrections batch that ran after its deadline, or for a replaced writer: a definite rollback, not a transport fault.
  ['correction_deadline_passed', 'correction_deadline_passed'], ['correction_writer_not_owner', 'correction_writer_not_owner'],
]);

/** SQLite's primary result codes: an extended code reports as its class, and nothing
 * else in a native message can reach the log. */
const SQLITE_CLASS = /\b(SQLITE_(?:ABORT|AUTH|BUSY|CANTOPEN|CONSTRAINT|CORRUPT|EMPTY|ERROR|FORMAT|FULL|INTERNAL|INTERRUPT|IOERR|LOCKED|MISMATCH|MISUSE|NOLFS|NOMEM|NOTADB|NOTFOUND|NOTICE|PERM|PROTOCOL|RANGE|READONLY|SCHEMA|TOOBIG|WARNING))(?![A-Z])/;
const FAULT_LINES_PER_MINUTE = 60;
let faultMinute = 0, faultLines = 0, faultsSuppressed = 0;
/** One line per bridge fault, bounded per isolate; the excess is counted on the next line.
 * console.log, not console.error: Workers Issues groups console.error output. */
function logFault(fields: Record<string, unknown>): void {
  const now = Date.now();
  if (now - faultMinute >= 60000) { faultMinute = now; faultLines = 0; }
  if (faultLines >= FAULT_LINES_PER_MINUTE) { faultsSuppressed++; return; }
  faultLines++;
  console.log(JSON.stringify({ event: 'd1.bridge.fault', ...fields, ...(faultsSuppressed ? { suppressed: faultsSuppressed } : {}) }));
  faultsSuppressed = 0;
}

/** Fixed binding, private machine authority and no public session fallback. A
 * failed/oversized response may follow a committed write: clients never retry.
 * Freshness is not durable replay protection; keep the credential private and
 * use the domain operations' existing receipts for explicit reconciliation.
 */
export async function handleRemoteD1Request(request: Request, env: RemoteD1Environment): Promise<Response> {
  const target = new URL(request.url), id = request.headers.get('x-d1-request-id');
  const envelope = { version: D1_REMOTE_VERSION, id: validId(id) ? id : null, namespace: env.D1_WORKER_NAMESPACE ?? null };
  const error = (status: number, code: string, diagnostic?: RemoteDiagnosticCode) => new Response(JSON.stringify({ ...envelope, ok: false, error: code, ...(diagnostic ? { diagnostic } : {}) }), { status, headers });
  if (env.D1_WORKER_ENABLED !== '1' || target.pathname !== D1_REMOTE_PATH || target.origin !== env.D1_WORKER_ORIGIN || target.search) return error(404, 'unavailable');
  if (request.method !== 'POST') return error(405, 'method');
  if (!env.APP_DB || !validSecret(env.D1_WORKER_SECRET) || !validNamespace(env.D1_WORKER_NAMESPACE)) return error(503, 'unconfigured');
  const at = request.headers.get('x-d1-issued-at') ?? '', scope = request.headers.get('x-d1-namespace');
  const fresh = () => /^\d{13}$/.test(at) && Date.now() - Number(at) <= 30000 && Number(at) - Date.now() <= 5000;
  if (!validId(id) || scope !== env.D1_WORKER_NAMESPACE || !fresh() || request.headers.has('origin')
    || request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return error(403, 'unauthorized');
  let body: string;
  try { body = await readRemoteText(request, AbortSignal.any([request.signal, AbortSignal.timeout(2000)])); }
  catch (cause) { return error(String(cause).includes('exceeds limit') ? 413 : 400, 'body'); }
  if (!fresh() || !await remoteMac(env.D1_WORKER_SECRET, request.url, scope, id, at, body, request.headers.get('x-d1-signature') ?? '')) return error(403, 'unauthorized');
  let payload;
  try { payload = validatePayload(JSON.parse(body)); } catch { return error(400, 'payload'); }
  // A corrections fence may not reach past the signed issue time plus the maximum
  // window, whatever the sender's clock did between the two, and names a well-formed owner.
  const owned = (value: unknown) => typeof value === 'string' && CORRECTION_WRITER_OWNER.test(value);
  for (const s of payload.statements) if (s.sql === CORRECTION_FENCE_SQL) {
    const [deadline, owner] = s.params.length === 2 ? s.params.map(decodeParam) : [];
    if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline > Number(at) + CORRECTION_DEADLINE_MAX_WINDOW_MS || !owned(owner)) return error(400, 'payload');
  }
  request.signal.throwIfAborted();
  // Fixed fields only: never SQL, params or native messages. A diagnosed refusal or a shared denial writes no line.
  const shape = { requestId: id, mode: payload.mode, statements: payload.statements.length };
  const fault = (status: number, kind: string, message = '') => {
    logFault({ ...shape, status, kind, diagnostic: null, sqlite: SQLITE_CLASS.exec(message)?.[1] ?? null, overload: /\boverloaded\b/i.test(message) });
    return error(status, kind);
  };
  let result: unknown[];
  try {
    const statements = payload.statements.map(s => env.APP_DB!.prepare(s.sql).bind(...s.params.map(decodeParam)));
    if (payload.mode === 'batch') result = await env.APP_DB.batch(statements);
    else {
      const statement = statements[0]!;
      result = [payload.mode === 'raw' ? await statement.raw({ columnNames: payload.columnNames ?? false })
        : payload.mode === 'first' ? await statement.first(payload.column)
          : payload.mode === 'run' ? await statement.run() : await statement.all()];
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '';
    // Only a statement the database ran and refused is an answer. Any other failure
    // (a binding or transport fault, an overloaded D1, a bind that never ran) got
    // none: a 503, which the client records as stage 'http', not as a refusal.
    if (!/^D1_ERROR: .*SQLITE_/s.test(message)) return fault(503, 'unreachable', message);
    // The one source-defined business refusal must keep its exact semantics.
    const shared = /^D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT(?: |$)/.test(message);
    // A few fixed trigger refusals cross as fixed codes, never as raw text.
    const raised = /^D1_ERROR: ([a-z_ ]{1,64}): SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_TRIGGER\))?$/.exec(message)?.[1];
    const label = raised === undefined ? undefined : TRIGGER_DIAGNOSTICS.get(raised);
    if (shared || validRemoteDiagnostic(label)) return error(500, shared ? 'shared-denied' : 'database', validRemoteDiagnostic(label) ? label : undefined);
    return fault(500, 'database', message);
  }
  try {
    validateResult(payload, result);
    const encoded = JSON.stringify({ ...envelope, ok: true, result });
    if (byteLength(encoded) > D1_REMOTE_BYTES) return fault(413, 'result-size');
    return new Response(encoded, { headers });
  } catch { return fault(500, 'result'); }
}
