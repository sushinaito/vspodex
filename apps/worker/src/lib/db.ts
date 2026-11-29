import { createDb, sql, withQueryDeadline } from '@tsukimi/db';
import { log } from './log';
import { statementTimeoutMs } from './statement-timeout';

let _db: ReturnType<typeof createDb> | null = null;
const databaseStatus = { schemaCompatible:null as boolean|null, requestedStatementTimeoutMs:60_000, effectiveStartupStatementTimeoutMs:null as number|null };
export function workerDatabaseStatus() { return {...databaseStatus}; }

let daemonPool = false;
let compatibilityProbe: Promise<void> | null = null;
let nextProbeAt = 0;
let probeFailures = 0;

/** Retry unknown results through existing daemon work, never health requests.
 * A completed incompatible result needs an operator/schema correction. An
 * unavailable connection says nothing about the schema and may recover.
 */
function maybeProbeCompatibility(client: WorkerClient): void {
  if (!daemonPool || databaseStatus.schemaCompatible !== null || compatibilityProbe || Date.now() < nextProbeAt) return;
  let transaction: Promise<boolean> | undefined;
  const probe = withQueryDeadline(10_000, () => transaction = client.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='500ms'; SET LOCAL idle_in_transaction_session_timeout='10s'`);
    const rows = await tx.execute<{compatible:boolean}>(sql`SELECT count(*)=2 AS compatible FROM pg_attribute
      WHERE attrelid=to_regclass('public.channel_platform_link') AND NOT attisdropped
        AND ((attname='poll_lease_owner' AND atttypid='uuid'::regtype)
          OR (attname='poll_lease_expires_at' AND atttypid='timestamptz'::regtype))`);
    if (typeof rows[0]?.compatible !== 'boolean') throw new Error('Schema probe returned no compatibility result');
    return rows[0].compatible;
  }), {detached:true}).then((compatible) => {
    if (_db !== client) return;
    databaseStatus.schemaCompatible = compatible;
    if (compatible) log.info('transaction probe ok');
    else log.error('Required migration0092 is missing or incompatible');
  }).catch((err) => {
    if (_db !== client) return;
    // Stay unknown/unready; one failed connection is not a schema verdict.
    const retryMs = Math.min(30_000 * 2 ** Math.min(probeFailures++, 7), 3_600_000);
    nextProbeAt = Date.now() + retryMs;
    log.error('transaction probe inconclusive; retrying after backoff', err, {retry_ms:retryMs});
  }).finally(async () => {
    // The application deadline may win before driver cancellation finishes.
    // Retain single flight through rollback/connection cleanup as well.
    await transaction?.catch(() => {});
    if (compatibilityProbe === probe) compatibilityProbe = null;
  });
  compatibilityProbe = probe;
}

type WorkerClient = ReturnType<typeof createDb>;

/**
 * Drizzle transaction on the worker pool. Same query-builder API as the
 * client (select/insert/execute) without `$client`.
 */
export type WorkerTx = Parameters<WorkerClient['transaction']>[0] extends (
  tx: infer T,
) => unknown
  ? T
  : never;

/**
 * Query-builder handle — the pooled client or an open transaction on it.
 * Typed this way so `db.transaction(async (tx: WorkerDb) => …)` typechecks
 * and `tx` can be passed to the same helpers as `db()`.
 */
export type WorkerDb = WorkerClient | WorkerTx;

export function db(): WorkerClient {
  if (_db) {
    maybeProbeCompatibility(_db);
    return _db;
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  // Worker uses the Supabase pooler (port 6543) instead of the direct
  // connection (port 5432). The direct hostname db.<ref>.supabase.co is
  // IPv6-only since Supabase's 2024 IPv4 deprecation, and several common
  // execution environments (GitHub-hosted Actions runners, some serverless
  // providers) are IPv4-only — those hosts get ENETUNREACH on every connect.
  // pgbouncer transaction mode forces prepare:false (named statements aren't
  // safe across pooled connections). Advisory locks are scoped to a tx via
  // pg_try_advisory_xact_lock so they release cleanly.
  // idleTimeout:0 = never close pooled connections on idle. The worker is a
  // single long-lived process, so its 5 connections should persist for the
  // process lifetime instead of being recycled every poll gap — each reconnect
  // re-runs postgres.js's ~380-row pg_type introspection, which at the previous
  // 20s idle timeout was the single biggest egress source in the DB. postgres.js
  // transparently reconnects if the pooler drops a connection.
  //
  // Daemon-vs-CLI timeout split: the shared singleton serves both the
  // long-lived daemons (serve/poll) and every one-shot CLI (prune-viewer-
  // snapshots, backfill-*, detect-events sweeps) dispatched via index.ts with
  // the command in argv[2]. Daemons keep the 60s/10s/60s server-side deadlines
  // (a wedged statement/tx would otherwise stall a poll loop indefinitely);
  // one-off CLIs legitimately exceed 60s, so they pass 0 to explicitly disable
  // the createDb defaults (PG treats 0 as no-limit) and restore unbounded runs.
  const cmd = process.argv[2];
  const isDaemon = cmd === 'serve' || cmd === 'poll';
  daemonPool = isDaemon;
  _db = createDb(url, {
    max: 5,
    prepare: false,
    idleTimeout: 0,
    connection: isDaemon
      ? {
          application_name: 'tsubaki-worker',
          statement_timeout: 60_000,
          lock_timeout: 10_000,
          idle_in_transaction_session_timeout: 60_000,
        }
      : {
          application_name: 'tsubaki-worker',
          statement_timeout: 0,
          lock_timeout: 0,
          idle_in_transaction_session_timeout: 0,
        },
  });
  // Verify Supavisor actually applied the startup-packet timeouts. They ride in
  // as postgres.js startup parameters through the transaction-mode pooler,
  // which — like PgBouncer's ignore_startup_parameters — may silently drop
  // them, leaving the backend with NO server-side deadline. Only check on the
  // daemon pool (avoid noise in one-shot CLIs, which intentionally disable
  // them). Fire-and-forget: never throw or block db().
  if (isDaemon) {
    const client = _db;
    void _db
      .execute(sql`SHOW statement_timeout`)
      // Raw execute hydrates values as strings (project convention).
      .then((rows) => {
        if (_db !== client) return;
        const effective = (rows as unknown as Array<{ statement_timeout: string }>)[0]
          ?.statement_timeout;
        databaseStatus.effectiveStartupStatementTimeoutMs=statementTimeoutMs(effective);
        if (statementTimeoutMs(effective) !== 60_000) {
          log.warn(
            'backend statement_timeout differs from the requested daemon deadline; startup parameters may be ignored',
            { statement_timeout: effective ?? null, requested_ms: 60_000 },
          );
        } else {
          log.info('backend statement_timeout verified', { statement_timeout: effective });
        }
      })
      .catch((err) => {
        log.warn('could not verify backend statement_timeout', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    // Boot-time insurance for the max_pipeline:0 / driver-patch pairing (see
    // packages/db/src/index.ts): with an unpatched postgres.js every
    // transaction fails with UNSAFE_TRANSACTION and leaks an open BEGIN on a
    // pooled socket. Surface that once at boot, before the first poll
    // transaction, instead of on a live tick. Unknown results retry through
    // ordinary daemon work with bounded backoff; no health-triggered SQL.
    maybeProbeCompatibility(_db);
  }
  return _db;
}

/**
 * Close the shared pool so a one-shot CLI process can exit promptly.
 *
 * The pool is created with idleTimeout:0 (warm-hold for the long-running
 * daemon — see above), so postgres.js never closes its sockets on idle. For a
 * one-shot command that means the open socket keeps the Node event loop alive
 * forever after the work is done: the process hangs until its GitHub Actions
 * job timeout SIGKILLs it, which surfaces as a "cancelled" run. Only the
 * one-shot commands call this (see apps/worker/src/index.ts); serve/poll keep
 * the pool warm for the whole process lifetime and never close it.
 */
export async function closeDb(): Promise<void> {
  if (_db) {
    const client = _db;
    _db = null;
    daemonPool = false;
    compatibilityProbe = null;
    nextProbeAt = 0;
    probeFailures = 0;
    databaseStatus.schemaCompatible = null;
    databaseStatus.effectiveStartupStatementTimeoutMs = null;
    await client.$client.end({ timeout: 5 });
  }
}
