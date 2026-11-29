import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';
import { cloudflareRequestContext, waitUntil, type CloudflareRequestContext } from './cloudflare-context';
import { withHandshakeRetry, type QueryCleanup } from './with-connection-retry';
import { webTypeMap, type TypeManifest } from './type-manifest';
import {assertPostgresStorageAllowed} from './native-storage-context';

export * from './schema';
export * from './ingest';
export * from './avatar';
export * from './topic';
export * from './event-detection';
export * from './collab-events';
export * from './websub';
export * from './websub-subscription';
export * from './honorifics';
export * from './collab-aliases';
export * from './collab-footer';
export * from './collab-provenance';
export * from './collab-constants';
export * from './collab-approved';
export * from './external-slot';
export * from './external-stream-order';
export * from './external-live';
export * from './visibility';
export * from './youtube-quota';
export * from './youtube-admission';
export * from './product-usage';
export { cloudflareRequestContext, waitUntil, type CloudflareRequestContext } from './cloudflare-context';
export { withQueryAbort, currentQueryAbortSignal } from './query-abort';
export { withQueryDeadline, QueryDeadlineError } from './query-deadline';
export {withNativeStorageScope,withNativeStorageResponseScope,currentNativeStorageScope,withNativeStorageWork,NativeStorageUnavailableError} from './native-storage-context';
export { sql } from 'drizzle-orm';
export { eq, and, or, ne, gt, gte, lt, lte, inArray, notInArray, like, ilike, isNull, isNotNull, desc, asc, count, sum } from 'drizzle-orm';
export {
  isHandshakeError,
  isConnectionError,
  HANDSHAKE_ERROR_CODES,
  CONNECTION_ERROR_CODES,
} from './connection-errors';

export type DB = ReturnType<typeof createDb>;

export interface CreateDbOptions {
  /** Explicit opt-in; normal discovery remains the default for every caller. */
  typeManifest?: TypeManifest;
  /** Turns the catalogue discovered after a manifest miss into the next manifest. */
  typeManifestLearn?: (types: TypeManifest['types']) => TypeManifest | undefined;
  max?: number;
  prepare?: boolean;
  idleTimeout?: number;
  connectTimeout?: number;
  /** Keep active-query cancellation alive after a serverless response. */
  queryCleanup?: QueryCleanup;
  connection?: {
    application_name?: string;
    statement_timeout?: number;
    lock_timeout?: number;
    idle_in_transaction_session_timeout?: number;
  };
}

/**
 * Create a Drizzle Postgres client. Pass the appropriate connection string for
 * the runtime. Tsubaki currently uses the Supabase **pooler** connection
 * (port 6543, transaction mode) for both the Render worker and Vercel.
 */
export function createDb(
  connectionString: string,
  opts?: CreateDbOptions,
) {
  assertPostgresStorageAllowed();
  const client = postgres(connectionString, {
    type_manifest: opts?.typeManifest,
    type_manifest_learn: opts?.typeManifestLearn,
    max: opts?.max ?? 10,
    prepare: opts?.prepare ?? false, // pgbouncer transaction mode requires prepare:false
    // Never pipeline a second statement onto a busy connection. Through
    // Supavisor's transaction mode (:6543, both runtimes) postgres.js's default
    // pipelining loses responses: it writes the next statement onto any
    // connection whose in-flight statement has NO bound parameters (drizzle
    // sends those through the simple protocol, and BEGIN is one of them);
    // Supavisor releases the backend on the first ReadyForQuery and the
    // pipelined responses are dropped, so those promises never settle, no error
    // is raised, and the connection never returns to the pool. Reproduced
    // against the production pooler 2026-09-14 (40 concurrent zero-parameter
    // selects on a max:5 pool -> 10/40 settled; 0 -> 40/40); upstream
    // porsager/postgres#970. Parameterized statements already ran one per
    // connection (describe-first), so this only changes scheduling for
    // zero-parameter statements and BEGIN/COMMIT.
    //
    // Load-bearing pair with patches/postgres@3.4.5.patch: at max_pipeline 0
    // the stock execute() short-circuits before `onexecute`, so sql.begin can
    // never reserve a connection and every transaction fails with
    // UNSAFE_TRANSACTION while leaving an open BEGIN on a pooled socket. The
    // patch evaluates `onexecute` before the pipeline gate; pipelining.test.ts
    // asserts both halves are present.
    max_pipeline: 0,
    // `idle_timeout` (seconds) closes pooled connections after N seconds idle.
    // Every NEW postgres.js connection re-runs a ~380-row pg_type introspection
    // on connect (it builds array/enum type parsers from it — we can't disable
    // via `fetch_types:false` without breaking text[]/uuid[] parsing). At
    // idle_timeout:20 the long-lived worker recycled its pool on every poll gap
    // → ~6.5k reconnects/day, making that catalog query the single biggest row
    // source in the DB (~1.5GB/mo of pure egress). Serverless (Vercel) keeps
    // 20s so frozen lambdas release connections; the worker passes 0 (never
    // close on idle) to hold its small pool warm for the process lifetime.
    idle_timeout: opts?.idleTimeout ?? 20,
    // `connect_timeout` (seconds) bounds how long a NEW connection may sit in
    // the dial+auth handshake. Supavisor under fair-use throttling stalls
    // exactly here (CONNECT_TIMEOUT/EAUTHTIMEOUT bursts, 2026-07-30/31), so a
    // serverless render must fail the attempt fast enough to retry within its
    // own `maxDuration` budget — getDb() passes 3 so one handshake retry
    // still fits a 20s page (3+3 cache + 3+3 direct ≈ 12s). Long-lived
    // runtimes keep the roomier default.
    connect_timeout: opts?.connectTimeout ?? 10,
    // Server-enforced deadlines matter through Supavisor because an
    // application-level Promise timeout cannot release a connection whose
    // backend session is still stuck inside a statement — BUT, measured
    // 2026-08-23: Supavisor's transaction mode (:6543, what both runtimes
    // use today) DROPS these startup parameters. `SHOW statement_timeout`
    // on a session opened with the exact web options reports the ROLE
    // default (2min), not the 60s passed here, and lock_timeout comes back
    // 0. They are kept because they DO apply on direct :5432 connections
    // (one-off CLIs, local dev) — but nothing served through the pooler may
    // rely on them: a wedged statement holds its backend slot until the
    // role default fires, so renders must bound their own awaits (see the
    // watch page's _slot-deadline.ts). Callers override per-key (caller
    // wins); passing 0 disables a given timeout since PG treats 0 as
    // no-limit — one-off worker CLIs use that to run unbounded.
    connection: {
      statement_timeout: 60_000,
      lock_timeout: 10_000,
      idle_in_transaction_session_timeout: 60_000,
      ...opts?.connection,
    },
  });
  // One CONNECT_TIMEOUT retry at the driver so search/notes/route-handler
  // queries get the same absorb cachedQuery used to provide only for
  // cached reads. Only pre-dispatch handshake failures retry — replaying
  // ECONNRESET after a committed INSERT is not safe.
  return drizzle(withHandshakeRetry(client, opts?.queryCleanup), { schema });
}

/**
 * Singleton DB used by Next.js server contexts. Reads DATABASE_URL from env.
 * In the worker, prefer constructing your own client with createDb() so you
 * can use the direct connection string and a higher pool size.
 */
let _db: DB | null = null;
/** Workers clients, one per request (keyed by that request's ExecutionContext). */
const _workerDbs = new WeakMap<object, DB>();
export function getDb(): DB {
  assertPostgresStorageAllowed();
  const cloudflare = cloudflareRequestContext();
  if (cloudflare) return getWorkerDb(cloudflare.env, cloudflare.ctx);
  if (_db) return _db;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set');
  }
  // idleTimeout 60 (not the 20s default): on Vercel every idle-closed
  // connection re-runs the ~400-row pg_type bootstrap on revival (see the
  // comment in createDb). Measured 2026-08-03: ~21 reconnects/min in steady
  // site traffic ≈ 200-400MB/day of Supabase egress — the dominant item on
  // the free-tier quota. 60s rides out normal request gaps while still
  // releasing connections from frozen lambdas; don't raise it much further,
  // Supavisor's client cap is finite and frozen lambdas hold sockets for the
  // full window. connectTimeout 3 keeps serverless renders failing fast
  // enough that a driver-level handshake retry still fits a 20s maxDuration
  // (see createDb comment).
  const typeMap = webTypeMap(url);
  _db = createDb(url, {
    max: 5,
    prepare: false,
    idleTimeout: 60,
    connectTimeout: 3,
    // Deadline responses must not freeze the fresh CancelRequest socket before
    // it reaches Supavisor. Its existing connect timeout and this invocation's
    // maxDuration still bound the attempt. No work is added to healthy reads.
    queryCleanup: waitUntil,
    typeManifest: typeMap?.manifest,
    typeManifestLearn: typeMap?.learn,
  });
  return _db;
}

/**
 * Cloudflare Workers cannot share a socket between requests: an I/O object
 * created while serving one request throws when another request touches it.
 * So the process-wide singleton above becomes one client per request, and the
 * pooling moves out to Hyperdrive (binding `HYPERDRIVE`), which holds the
 * origin connections to Supabase. `DATABASE_URL` remains the fallback for
 * `wrangler dev` without a Hyperdrive binding.
 *
 * Every new postgres.js connection runs the ~11 KB pg_type discovery unless a
 * type manifest matches, and per-request clients make that per request. The
 * manifest is validated against `DATABASE_URL` (the origin it was generated
 * from) because the Hyperdrive URL is a local proxy address; the patched
 * driver still verifies the live catalogue fingerprint on every connection
 * and falls back to discovery on any mismatch. After a catalogue change the
 * first such discovery in an isolate becomes the manifest for requests created
 * afterwards (`typeManifestLearner`), so a new table costs a few discoveries
 * per isolate rather than one per request until the secret is regenerated.
 */
function getWorkerDb(env: Record<string, unknown>, ctx: CloudflareRequestContext['ctx']): DB {
  const existing = _workerDbs.get(ctx);
  if (existing) return existing;
  const hyperdrive = env.HYPERDRIVE as { connectionString?: string } | undefined;
  const origin = process.env.DATABASE_URL;
  const url = hyperdrive?.connectionString ?? origin;
  if (!url) {
    throw new Error('Neither the HYPERDRIVE binding nor DATABASE_URL is set');
  }
  const typeMap = origin ? webTypeMap(origin) : undefined;
  const db = createDb(url, {
    // Workers allow six simultaneous outbound connections per request.
    max: 5,
    prepare: false,
    idleTimeout: 20,
    connectTimeout: 3,
    queryCleanup: (promise) => ctx.waitUntil(promise),
    typeManifest: typeMap?.manifest,
    typeManifestLearn: typeMap?.learn,
  });
  _workerDbs.set(ctx, db);
  return db;
}

export * from './external-live-store';
