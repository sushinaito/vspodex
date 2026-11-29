/**
 * Server-owned database backend selection for one Workers request.
 *
 * PostgreSQL (Hyperdrive) is the default and costs nothing extra here. The
 * native D1 backend is chosen only by deployment configuration — never by
 * anything in the request — and a native request has no PostgreSQL fallback:
 * a bad configuration, an unverified database or a stray PostgreSQL access
 * fails the request instead of quietly reading the other database.
 */
import { NATIVE_CATALOG_HASH, NATIVE_SIMILARITY_THRESHOLD, NATIVE_TEXT_PROFILE_ID } from '@tsukimi/db/d1/native-identity';
import { withNativeWebResponse, type NativeUsage, type NativeUsageSettled, type NativeWebBinding } from '../lib/db/native-web-context';
import type { WebSearchAdmission } from './search-budget';

export interface WebBackendEnvironment {
  /** `postgres` (default) or `d1`. */
  APP_DATABASE_BACKEND?: string;
  APP_DB?: NativeWebBinding;
  /** Immutable identity of this database + schema; also partitions shared caches. */
  APP_DB_NAMESPACE?: string;
  /** The import this database was built from; must match its stored identity. */
  D1_IMPORT_SNAPSHOT_ID?: string;
}

const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' };
const refuse = (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers });

const IDENTITY = 'SELECT s.snapshot_id,s.catalog_hash,(SELECT count(*) FROM app_postgres_text_profile WHERE id=?) AS profile FROM _d1_import_state s WHERE s.id=1';
// One read per isolate and binding. Only success is remembered, so a database
// that is not ready yet is rechecked on the next request rather than trusted.
const verified = new WeakMap<object, Set<string>>();

async function verifyIdentity(binding: NativeWebBinding, snapshotId: string): Promise<boolean> {
  if (verified.get(binding)?.has(snapshotId)) return true;
  const result = await binding.prepare(IDENTITY).bind(NATIVE_TEXT_PROFILE_ID).all<{ snapshot_id: unknown; catalog_hash: unknown; profile: unknown }>();
  const row = result?.success === true && Array.isArray(result.results) && result.results.length === 1 && result.meta?.rows_written === 0
    ? result.results[0] : undefined;
  if (row?.snapshot_id !== snapshotId || row.catalog_hash !== NATIVE_CATALOG_HASH || row.profile !== 1) return false;
  const known = verified.get(binding) ?? new Set<string>();
  known.add(snapshotId);
  verified.set(binding, known);
  return true;
}

// A D1 request the search budget did not classify may run no search statement.
const EXEMPT: WebSearchAdmission = { search: { state: 'exempt', ceilingRows: 0, retryAfterSeconds: 60 } };
const NO_USAGE: NativeUsage = { rowsRead: 0, statements: 0, pending: 0, unknown: 0 };

/**
 * `admission` comes from cloudflare/search-budget.ts; PostgreSQL ignores it.
 * `withhold` comes from the response cache (response-cache.mjs): it is called
 * at the end of the body when the request refused a statement after its
 * response had started, so a 200 carrying an error or busy notice is never
 * stored. Never called on PostgreSQL.
 */
export async function withWebBackend(env: WebBackendEnvironment, serve: () => Promise<Response>, admission?: WebSearchAdmission,
  withhold?: () => void): Promise<Response> {
  const backend = env.APP_DATABASE_BACKEND || 'postgres';
  if (backend === 'postgres') return serve();
  const gate = admission ?? EXEMPT;
  const binding = env.APP_DB, namespace = env.APP_DB_NAMESPACE, snapshotId = env.D1_IMPORT_SNAPSHOT_ID;
  if (backend !== 'd1' || !binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function'
      || typeof namespace !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(namespace)
      || typeof snapshotId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(snapshotId)) {
    gate.settle?.(NO_USAGE);
    return refuse(503, 'storage-unavailable');
  }
  try {
    if (!await verifyIdentity(binding, snapshotId)) {
      gate.settle?.(NO_USAGE);
      return refuse(503, 'storage-unavailable');
    }
  } catch {
    gate.settle?.(NO_USAGE);
    return refuse(503, 'storage-unavailable');
  }
  let violated = false;
  const report = (violation: Error | undefined) => {
    if (!violation || violated) return;
    violated = true;
    console.error('[native-storage] PostgreSQL access attempted in a native request:', violation.message);
  };
  const end = (violation: Error | undefined, usage: NativeUsage, settled: NativeUsageSettled, refused: boolean) => {
    // A refusal or a PostgreSQL violation may have put an error inside a 200 body.
    if (refused || violation) withhold?.();
    gate.settle?.(usage, settled);
    report(violation);
  };
  try {
    return await withNativeWebResponse(
      { binding, namespace, textProfile: NATIVE_TEXT_PROFILE_ID, similarityThreshold: NATIVE_SIMILARITY_THRESHOLD, search: gate.search }, serve, end);
  } catch (error) {
    // The body's end already settled a scope that started; this covers one that never did.
    gate.settle?.(undefined);
    if ((error as { code?: unknown } | null)?.code !== 'NATIVE_STORAGE_UNAVAILABLE') throw error;
    report(error as Error);
    return refuse(500, 'storage-violation');
  }
}
