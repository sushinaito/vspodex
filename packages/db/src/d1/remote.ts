import type { AnyD1Database } from 'drizzle-orm/d1';
import {
  D1_REMOTE_VERSION, D1_REMOTE_BYTES, byteLength, validSecret, validNamespace, assertRemoteURL,
  assertRuntimeSQL, encodeParam, validatePayload, validateResult, remoteMac, readRemoteText, within,
  validRemoteDiagnostic, type RemoteDiagnosticCode, type RemoteStatement, type RemotePayload,
} from './remote-protocol';

type NativeStatement = ReturnType<AnyD1Database['prepare']>;

export interface RemoteD1Failure {
  readonly stage: 'transport' | 'http' | 'content-type' | 'decode' | 'envelope' | 'database' | 'result';
  readonly httpStatus: number | null;
  readonly requestId: string;
  readonly code: RemoteDiagnosticCode | null;
}
const failures = new WeakMap<object, Readonly<RemoteD1Failure>>();
/** Observation only. Copied data and unrelated exceptions have no receipt. */
export const remoteD1Failure = (error: unknown): Readonly<RemoteD1Failure> | undefined => error !== null && typeof error === 'object' ? failures.get(error) : undefined;

export interface RemoteD1Options {
  url: string;
  namespace: string;
  secret: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /** Observer for the worker request meter: called once per HTTPS attempt,
   * after it settles. It cannot change the result; its errors are swallowed. */
  onDispatch?: (event: RemoteD1Dispatch) => void;
}
export interface RemoteD1Dispatch { mode: RemotePayload['mode']; statements: number; bytes: number; ok: boolean; ms: number }
/** One HTTPS attempt per operation, with no redirect, replica, retry or fallback.
 * Unknown writes stay unknown; domain receipts govern later reconciliation.
 */
export function createRemoteD1(options: RemoteD1Options): Pick<AnyD1Database, 'prepare' | 'batch'> {
  const target = assertRemoteURL(options.url).toString(), timeout = options.timeoutMs ?? 30000;
  if (!validNamespace(options.namespace) || !validSecret(options.secret) || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 30000) throw new Error('Invalid D1 remote configuration');
  const request = options.fetch ?? fetch.bind(globalThis);
  const statements = new WeakMap<object, RemoteStatement>();
  const dispatch = async (payload: RemotePayload): Promise<unknown[]> => {
    validatePayload(payload);
    const body = JSON.stringify(payload), bytes = byteLength(body);
    if (bytes > D1_REMOTE_BYTES) throw new Error('Invalid D1 remote request size');
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
    const id = crypto.randomUUID(), at = String(Date.now());
    let started: number | undefined, ok = false;
    let stage: RemoteD1Failure['stage'] = 'transport', httpStatus: number | null = null, code: RemoteDiagnosticCode | null = null;
    try {
      signal.throwIfAborted();
      const signature = await remoteMac(options.secret, target, options.namespace, id, at, body) as string;
      signal.throwIfAborted();
      const init = {
        method: 'POST', redirect: 'error' as const, credentials: 'omit' as const, cache: 'no-store' as const, body, signal,
        headers: { 'content-type': 'application/json', 'x-d1-namespace': options.namespace, 'x-d1-request-id': id, 'x-d1-issued-at': at, 'x-d1-signature': signature }
      };
      started = performance.now();
      const pending = request(target, init);
      void pending.then(r => { if (signal.aborted) void r.body?.cancel().catch(() => { }); }, () => { });
      const response = await within(pending, signal);
      httpStatus = response.status; stage = 'http';
      if (response.status !== 200 && response.status !== 500) { void response.body?.cancel().catch(() => { }); throw new Error('response'); }
      stage = 'content-type';
      if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') { void response.body?.cancel().catch(() => { }); throw new Error('content-type'); }
      stage = 'decode';
      const value: unknown = JSON.parse(await readRemoteText(response, signal));
      signal.throwIfAborted();
      stage = 'envelope';
      if (!value || typeof value !== 'object' || !('version' in value) || !('id' in value) || !('namespace' in value) || !('ok' in value) || value.version !== D1_REMOTE_VERSION || value.id !== id || value.namespace !== options.namespace) throw new Error('envelope');
      // A result the bridge could not return is not a database refusal.
      stage = response.status === 500 && value.ok === false && 'error' in value && value.error === 'result' ? 'result' : 'database';
      if (response.status === 500 && value.ok === false && 'error' in value && value.error === 'database' && 'diagnostic' in value && validRemoteDiagnostic(value.diagnostic)) code = value.diagnostic;
      if (response.status === 500 && value.ok === false && 'error' in value && value.error === 'shared-denied') throw new Error('D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT');
      if (response.status !== 200 || value.ok !== true || !('result' in value)) throw new Error('database');
      stage = 'result'; validateResult(payload, value.result);
      ok = true;
      return value.result;
    } catch (cause) {
      const error = cause instanceof Error && cause.message === 'D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT' ? cause : new Error('D1 remote operation failed; outcome may have committed; do not automatically retry');
      failures.set(error, Object.freeze({ stage, httpStatus, requestId: id, code }));
      throw error;
    } finally {
      // Only attempts that reached fetch are observed; nothing here can resend.
      if (started !== undefined && options.onDispatch) {
        try {
          const observed: unknown = options.onDispatch({ mode: payload.mode, statements: payload.statements.length, bytes, ok, ms: performance.now() - started });
          if (observed instanceof Promise) observed.catch(() => { });
        } catch { /* The meter only observes. */ }
      }
    }
  };
  const prepare = (sql: string, params: RemoteStatement['params'] = []): NativeStatement => {
    assertRuntimeSQL(sql);
    const data = { sql, params };
    const statement = {
      bind: (...values: unknown[]) => {
        if (values.length > 100) throw new Error('Invalid D1 parameter count');
        return prepare(sql, values.map(encodeParam));
      },
      all: async () => (await dispatch({ mode: 'all', statements: [data] }))[0],
      run: async () => (await dispatch({ mode: 'run', statements: [data] }))[0],
      raw: async (opts: { columnNames?: boolean } = {}) => (await dispatch({ mode: 'raw', statements: [data], columnNames: opts.columnNames }))[0],
      first: async (column?: string) => (await dispatch({ mode: 'first', statements: [data], column }))[0],
    };
    // Generic row types are chosen by the SQL caller; dispatch has validated
    // the native result shape before this compatible statement returns it.
    const native = statement as NativeStatement;
    statements.set(native, data);
    return native;
  };
  return {
    prepare,
    batch: async (batch: object[]) => {
      const native = batch.map(s => { const value = statements.get(s); if (!value) throw new Error('Foreign D1 statement'); return value; });
      return dispatch({ mode: 'batch', statements: native });
    },
  } as Pick<AnyD1Database, 'prepare' | 'batch'>;
}
