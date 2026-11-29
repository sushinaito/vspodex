/**
 * Source side of the full-copy operator tool: metadata-only planning and the
 * single repeatable-read export. Every source call is reserved in the usage
 * ledger before it is sent and settled with the bytes actually received.
 *
 * The connection URL comes from one environment variable. It is never taken
 * from a command-line argument, never printed and never written to an artifact.
 */
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import net from 'node:net';
import {accountExportFilter, CONFIRMED_AUTH_USER, createContract, createExportQuery, prepareChunk, TransferValueError} from './transfer.mjs';
import {COPY_MANIFEST_LIMITS, copyOrphanSummary, dependencyOrder, normalizeCopyOrphans} from './copy-manifest.mjs';
import {CopyRunError, hashOf, nextNumbered} from './copy-run-workdir.mjs';

export const SOURCE_ENV = 'D1_COPY_SOURCE_URL';
export const SOURCE_LIMITS = Object.freeze({
  pageBytesDefault: 262144, pageBytesMin: 4096, pageBytesMax: 1_900_000,
  // One D1 batch through the private transport holds at most 100 statements of
  // at most 100 bound parameters, and the first statement is the receipt.
  batchStatements: 100, statementParameters: 100, rowsMax: 1000,
  // Allowance added to every reservation for protocol framing around a result.
  callReserve: 4096, sessionReserve: 16384,
  catalogBytes: 524288, authManifestBytes: 262144, authIdentities: 1000, authEvents: 1000, authOrphans: 1000,
});
export const MAX_CHUNK_BYTES = 1_900_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const splitKey = key => [key.slice(0, key.indexOf('.')), key.slice(key.indexOf('.') + 1)];
const integer = (value, label) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new CopyRunError('source returned an invalid ' + label, {}, {status: 'failed'});
  return n;
};

/** Build the metered source connection from the environment. Nothing here is printed. */
export function openSourceFromEnv(env, {rehearsal}) {
  const value = env[SOURCE_ENV];
  if (typeof value !== 'string' || !value) throw new CopyRunError('source connection is not configured', {variable: SOURCE_ENV});
  let url;
  try { url = new URL(value); } catch { throw new CopyRunError('source connection variable is not a valid URL', {variable: SOURCE_ENV}); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new CopyRunError('source connection variable is not a PostgreSQL URL', {variable: SOURCE_ENV});
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  // The relaxed rehearsal drift gate is never available against a hosted source.
  if (rehearsal && !loopback) throw new CopyRunError('a rehearsal work directory accepts only a loopback source');
  if (!loopback && !['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode') ?? '')) throw new CopyRunError('source connection must require TLS (sslmode)', {variable: SOURCE_ENV});
  const postgres = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('postgres');
  const sockets = [];
  // The driver is handed an already-connected socket so the raw bytes received
  // (TLS records included) can be read back from it after every call.
  const socket = options => new Promise((resolve, reject) => {
    const host = Array.isArray(options.host) ? options.host[0] : options.host;
    const port = Array.isArray(options.port) ? options.port[0] : options.port;
    const connection = net.connect({host, port});
    connection.host = host; connection.port = port;
    const timer = setTimeout(() => { connection.destroy(); reject(new Error('connect timeout')); }, 30000);
    connection.once('error', error => { clearTimeout(timer); reject(error); });
    connection.once('connect', () => { clearTimeout(timer); connection.removeAllListeners('error'); sockets.push(connection); resolve(connection); });
  });
  const sql = postgres(value, {max: 1, prepare: false, fetch_types: false, max_pipeline: 0, idle_timeout: 0, connect_timeout: 30, onnotice: () => {}, socket});
  return {
    rehearsal,
    wireBytes: () => sockets.reduce((total, connection) => total + connection.bytesRead, 0),
    // One connection, one transaction: a snapshot cannot continue anywhere else.
    snapshot: run => sql.begin('isolation level repeatable read read only', tx => run({query: (text, params = []) => tx.unsafe(text, params)})),
    end: () => sql.end({timeout: 5}),
  };
}

/** Totals of the source ledger. A reservation that was never settled stays charged in full. */
export function sourceUsage(entries) {
  const open = new Map(), byPhase = {}, byTable = {};
  let settled = 0, calls = 0, payloadBytes = 0;
  for (const entry of entries) {
    if (entry.type === 'reserve') open.set(entry.id, entry);
    else if (entry.type === 'settle') {
      open.delete(entry.id); calls++; settled += entry.wireBytes; payloadBytes += entry.payloadBytes ?? 0;
      byPhase[entry.phase] = (byPhase[entry.phase] ?? 0) + entry.wireBytes;
      if (entry.table) byTable[entry.table] = (byTable[entry.table] ?? 0) + entry.wireBytes;
    }
  }
  const reserved = [...open.values()].reduce((total, entry) => total + entry.maxBytes, 0);
  return {calls, settledBytes: settled, unsettledReservedBytes: reserved, totalBytes: settled + reserved, payloadBytes, byPhase, byTable};
}

function createMeter({workDir, source, maxSourceBytes}) {
  let total = sourceUsage(workDir.scanLedger('source')).totalBytes, next = 0, attributed = 0, session = null;
  const run = Date.now().toString(36) + '-' + process.pid.toString(36), baseline = source.wireBytes?.() ?? 0;
  const admit = (fields, maxBytes) => {
    if (maxSourceBytes !== null && total + maxBytes > maxSourceBytes) {
      throw new CopyRunError('source byte budget reached; the call was not sent', {spentSourceBytes: total, nextCallMaxBytes: maxBytes, maxSourceBytes, ...(fields.table ? {table: fields.table} : {})}, {status: 'stopped'});
    }
    const id = run + '-' + (next++);
    workDir.appendLedger('source', {type: 'reserve', id, ...fields, maxBytes});
    total += maxBytes;
    return id;
  };
  return {
    total: () => total,
    /** Connection setup, BEGIN and COMMIT belong to no single call: reserved up front, settled when the connection is closed. */
    openSession(fields) { session = {fields: {...fields, call: 'session'}, maxBytes: SOURCE_LIMITS.sessionReserve}; session.id = admit(session.fields, session.maxBytes); },
    closeSession() {
      if (!session) return;
      const wireBytes = source.wireBytes ? Math.max(0, source.wireBytes() - baseline - attributed) : 1024;
      total += wireBytes - session.maxBytes;
      workDir.appendLedger('source', {type: 'settle', id: session.id, ...session.fields, wireBytes, totalBytes: total});
      session = null;
    },
    /** Reserve the worst case, send one call, then settle with what arrived. */
    async call(fields, maxBytes, send, measure = () => ({})) {
      const id = admit(fields, maxBytes), before = source.wireBytes?.();
      let rows, failure;
      try { rows = await send(); } catch (error) { failure = error; }
      const measured = before === undefined ? null : source.wireBytes() - before;
      if (measured !== null) attributed += measured;
      const details = failure ? {} : measure(rows);
      // A source without a socket meter is charged the reported payload plus the framing allowance.
      const wireBytes = failure && measured === null ? maxBytes : measured ?? (details.payloadBytes ?? 0) + 1024;
      total += wireBytes - maxBytes;
      workDir.appendLedger('source', {type: 'settle', id, ...fields, wireBytes, ...details, ...(failure ? {outcome: 'failed'} : {}), totalBytes: total});
      if (failure) {
        if (failure instanceof CopyRunError) throw failure;
        const sqlstate = typeof failure?.code === 'string' && /^[0-9A-Z]{5}$/.test(failure.code) ? failure.code : null;
        throw new CopyRunError('source call failed', {call: fields.call, ...(fields.table ? {table: fields.table} : {}), ...(sqlstate ? {sqlstate} : {})}, {status: 'failed', cause: failure});
      }
      return rows;
    },
  };
}

/**
 * Bounded Auth counts for the plan: confirmed live identities (admitted), profiles
 * whose Auth user no longer exists (historical orphans: excluded and barred), and
 * profiles whose Auth user exists but is unconfirmed or soft-deleted (refused).
 */
export const AUTH_COUNTS_SQL = `SELECT (SELECT count(*) FROM (SELECT 1 FROM auth.users u WHERE ${CONFIRMED_AUTH_USER} LIMIT ${SOURCE_LIMITS.authIdentities + 1}) AS c)::integer AS identities, `
  + `(SELECT count(*) FROM (SELECT 1 FROM public.user_profile p WHERE NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p.supabase_user_id) LIMIT ${SOURCE_LIMITS.authOrphans + 1}) AS o)::integer AS orphan_profiles, `
  + `(SELECT count(*) FROM public.user_profile p JOIN auth.users u ON u.id=p.supabase_user_id WHERE NOT (${CONFIRMED_AUTH_USER}))::integer AS unconfirmed_profiles`;

/** The existing bounded metadata query, without its own BEGIN/COMMIT, plus a digest-only form. */
export function catalogQueries() {
  const file = readFileSync(new URL('./catalog.sql', import.meta.url), 'utf8');
  const start = file.indexOf('WITH app_schemas AS'), end = file.lastIndexOf('COMMIT;'), tail = file.lastIndexOf('SELECT to_char(');
  if (!file.startsWith('BEGIN READ ONLY;') || start < 0 || end < start || tail < start || tail > end || !file.includes('<=524288 THEN catalog ELSE NULL END')) {
    throw new CopyRunError('catalog.sql no longer has the shape this tool was built for', {}, {status: 'failed'});
  }
  return {
    select: file.slice(start, end).trim().replace(/;$/, ''),
    digest: file.slice(start, tail) + "SELECT octet_length(catalog::text) AS bytes, encode(sha256(convert_to(catalog::text,'UTF8')),'hex') AS digest FROM packed",
  };
}

/** What the transfer contract actually depends on; used only to compare a synthetic rehearsal source. */
export function contractProjection(catalog) {
  const contract = createContract(catalog), order = dependencyOrder(catalog);
  return {
    enums: catalog.enums.map(e => ({schema: e.schema, name: e.name, labels: e.labels})).sort((a, b) => (a.schema + '.' + a.name).localeCompare(b.schema + '.' + b.name)),
    tables: contract.tables.map(t => ({
      key: t.key, primaryKey: t.primaryKey,
      columns: t.columns.map(c => ({name: c.name, type: c.type, typeSchema: c.typeSchema, typeName: c.typeName, nullable: c.nullable, identity: c.identity, generated: c.generated, collation: c.collation})),
    })).sort((a, b) => a.key.localeCompare(b.key)),
    order: order.tables, external: order.external,
  };
}

function driftDetail(expected, live, rehearsal) {
  const index = (list, name) => new Map((Array.isArray(list) ? list : []).map(item => [name(item), hashOf(item)]));
  const differing = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key)).sort();
  const relation = t => t.schema + '.' + t.name, routine = f => f.schema + '.' + f.name + '(' + f.arguments + ')';
  if (rehearsal) {
    // Only what the rehearsal gate compares: the transfer contract of each table and the enum labels.
    let projected = null;
    try { projected = contractProjection(live); } catch { /* an unusable live catalog differs everywhere */ }
    const wanted = contractProjection(expected);
    return {tables: differing(index(wanted.tables, t => t.key), index(projected?.tables, t => t.key)), functions: [], enums: differing(index(wanted.enums, relation), index(projected?.enums, relation))};
  }
  return {
    tables: differing(index(expected.tables, relation), index(live?.tables, relation)),
    functions: differing(index(expected.functions, routine), index(live?.functions, routine)),
    enums: differing(index(expected.enums, relation), index(live?.enums, relation)),
  };
}

/** Rows per page such that the prepared chunk always fits one bounded D1 batch. */
export function rowLimitFor(table) {
  const width = Math.floor(SOURCE_LIMITS.statementParameters / table.columns.length);
  const auxiliary = table.key === 'public.song' ? 4 : 0; // derived search maintenance shares the batch
  return Math.max(1, Math.min(SOURCE_LIMITS.rowsMax, width * (SOURCE_LIMITS.batchStatements - 1 - auxiliary)));
}

/**
 * Timestamps and dates the text wire cannot carry (infinite, BC, beyond year
 * 9999). The export projection refuses them row by row; `plan` counts them on
 * the server first so an export that would stop is never started. Nothing but
 * the count leaves the source.
 */
function unrepresentable(table) {
  const guards = table.columns.flatMap(column => {
    const c = quote(column.name);
    if (column.type === 'timestamp with time zone') return [`(${c} IS NOT NULL AND (NOT isfinite(${c}) OR ${c} < TIMESTAMPTZ '0001-01-01 00:00:00+00' OR ${c} >= TIMESTAMPTZ '10000-01-01 00:00:00+00'))`];
    if (column.type === 'date') return [`(${c} IS NOT NULL AND (NOT isfinite(${c}) OR ${c} < DATE '0001-01-01' OR ${c} > DATE '9999-12-31'))`];
    return [];
  });
  return guards.length ? guards.join(' OR ') : null;
}

function recordExpression(contract, key) {
  const {sql} = createExportQuery(contract, key, {limit: 1});
  const start = sql.indexOf(' AS ordinal, '), end = sql.indexOf(' AS record FROM ');
  if (start < 0 || end < start) throw new CopyRunError('export projection no longer has the expected shape', {}, {status: 'failed'});
  return sql.slice(start + ' AS ordinal, '.length, end);
}

async function openSnapshot(tx, meter, fields, {statementTimeoutMs, lockTimeoutMs}) {
  // Supavisor drops startup GUCs, so the timeouts are set inside the transaction.
  await meter.call({...fields, call: 'timeouts'}, SOURCE_LIMITS.callReserve, () => tx.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`));
  await meter.call({...fields, call: 'timeouts'}, SOURCE_LIMITS.callReserve, () => tx.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`));
  const rows = await meter.call({...fields, call: 'snapshot'}, SOURCE_LIMITS.callReserve, () => tx.query("SELECT pg_current_snapshot()::text AS snapshot, current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only, current_setting('server_version_num') AS version"));
  const row = rows[0];
  if (rows.length !== 1 || row.isolation !== 'repeatable read' || row.read_only !== 'on' || !/^\d+:\d+:(?:\d+(?:,\d+)*)?$/.test(row.snapshot ?? '')) {
    throw new CopyRunError('source transaction is not a read-only repeatable-read snapshot', {}, {status: 'failed'});
  }
  return {sourceSnapshot: row.snapshot, isolation: row.isolation, readOnly: row.read_only, serverVersion: String(row.version)};
}

/**
 * Metadata only: live catalog, server-side row counts and the exact size of the
 * export projection. No row content leaves the source.
 */
export async function planSource({workDir, source, catalog, rehearsal, pageBytes, maxSourceBytes, statementTimeoutMs, lockTimeoutMs}) {
  const contract = createContract(catalog), queries = catalogQueries(), planId = nextNumbered(workDir, 'plan', 'plan');
  const meter = createMeter({workDir, source, maxSourceBytes}), fields = {phase: 'plan', planId}, spentBefore = meter.total();
  const base = {version: 1, planId, mode: rehearsal ? 'rehearsal' : 'production', driftGate: rehearsal ? 'contract-projection' : 'full-catalog-hash', catalogHash: contract.hash, pageBytes, maxSourceBytes};
  const finish = (plan, extra = {}) => ({plan, extra});
  const inspect = async tx => {
    const snapshot = await openSnapshot(tx, meter, fields, {statementTimeoutMs: 5000, lockTimeoutMs});
    const captured = await meter.call({...fields, call: 'catalog'}, SOURCE_LIMITS.catalogBytes + SOURCE_LIMITS.callReserve, () => tx.query(queries.select), rows => ({rows: rows.length, payloadBytes: integer(rows[0]?.bytes ?? 0, 'catalog size')}));
    if (captured.length !== 1 || captured[0].catalog === null || typeof captured[0].catalog !== 'object') {
      return finish({status: 'refused', reason: 'catalog-withheld', ...snapshot, sourceCatalogBytes: integer(captured[0]?.bytes ?? 0, 'catalog size')});
    }
    const live = captured[0].catalog, sourceCatalogBytes = integer(captured[0].bytes, 'catalog size');
    const digest = await meter.call({...fields, call: 'catalog-digest'}, SOURCE_LIMITS.callReserve, () => tx.query(queries.digest), rows => ({rows: rows.length}));
    if (digest.length !== 1 || integer(digest[0].bytes, 'catalog size') !== sourceCatalogBytes || !/^[a-f0-9]{64}$/.test(digest[0].digest ?? '')) throw new CopyRunError('source catalog changed within one snapshot', {}, {status: 'failed'});
    let liveCatalogHash = null, liveProjectionHash = null, matches = false;
    try {
      liveCatalogHash = createContract(live).hash;
      if (rehearsal) { liveProjectionHash = hashOf(contractProjection(live)); matches = liveProjectionHash === hashOf(contractProjection(catalog)); }
      else matches = liveCatalogHash === contract.hash;
    } catch { matches = false; }
    const identity = {...snapshot, liveCatalogHash, ...(rehearsal ? {liveProjectionHash, expectedProjectionHash: hashOf(contractProjection(catalog))} : {}), sourceCatalogDigest: digest[0].digest, sourceCatalogBytes};
    if (!matches) {
      const detail = driftDetail(catalog, live, rehearsal);
      return finish({status: 'refused', reason: 'catalog-drift', ...identity, drift: {tables: detail.tables.length, functions: detail.functions.length, enums: detail.enums.length}}, {driftDetail: detail, liveCatalog: live});
    }

    // Auth identity prerequisites: presence and bounded counts only. There is no
    // source outbox (owner decision 2026-10-01): retained deletion events are 0.
    const users = await meter.call({...fields, call: 'auth-users'}, SOURCE_LIMITS.callReserve, () => tx.query("SELECT to_regclass('auth.users') IS NOT NULL AS users"), rows => ({rows: rows.length}));
    if (users.length !== 1 || users[0].users !== true) return finish({status: 'refused', reason: 'auth-users-missing', ...identity});
    const counts = await meter.call({...fields, call: 'auth-counts'}, SOURCE_LIMITS.callReserve, () => tx.query(AUTH_COUNTS_SQL), rows => ({rows: rows.length}));
    if (counts.length !== 1) throw new CopyRunError('source returned an invalid Auth count', {}, {status: 'failed'});
    const auth = {identities: integer(counts[0].identities, 'identity count'), events: 0, orphanProfiles: integer(counts[0].orphan_profiles, 'orphan count')};
    if (auth.identities > SOURCE_LIMITS.authIdentities || auth.orphanProfiles > SOURCE_LIMITS.authOrphans) return finish({status: 'refused', reason: 'auth-manifest-bound', ...identity, auth});
    if (integer(counts[0].unconfirmed_profiles, 'unconfirmed count') !== 0) return finish({status: 'refused', reason: 'auth-unconfirmed-profile', ...identity, auth: {...auth, unconfirmedProfiles: integer(counts[0].unconfirmed_profiles, 'unconfirmed count')}});

    const statistics = await meter.call({...fields, call: 'statistics'}, 65536 + SOURCE_LIMITS.callReserve, () => tx.query(
      "SELECT n.nspname AS schema, c.relname AS name, c.reltuples::bigint::text AS reltuples, pg_table_size(c.oid)::text AS table_bytes, pg_total_relation_size(c.oid)::text AS total_bytes, COALESCE(s.n_live_tup,0)::text AS live_rows FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_stat_user_tables s ON s.relid=c.oid WHERE c.relkind='r' AND n.nspname IN ('public','cursor_review','subtitle_runner_api') ORDER BY 1,2 LIMIT 500"), rows => ({rows: rows.length}));
    const stats = new Map(statistics.map(row => [row.schema + '.' + row.name, {reltuples: Number(row.reltuples), liveRows: Number(row.live_rows), tableBytes: Number(row.table_bytes), totalBytes: Number(row.total_bytes)}]));

    // Exact size of what the export will return, computed and summed on the server.
    await meter.call({...fields, call: 'timeouts'}, SOURCE_LIMITS.callReserve, () => tx.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`));
    const tables = [];
    for (const key of dependencyOrder(catalog).tables) {
      const table = contract.tables.find(t => t.key === key), [schema, name] = splitKey(key);
      // The same account filter as the export, so the plan measures exactly what will be read.
      const filter = accountExportFilter(contract, key);
      const measured = await meter.call({...fields, call: 'size', table: key}, SOURCE_LIMITS.callReserve, () => tx.query(
        `SELECT count(*)::text AS rows, COALESCE(sum(b),0)::text AS bytes, COALESCE(max(b),0)::text AS max_row, (count(*) FILTER (WHERE lossy))::text AS lossy FROM (SELECT octet_length((${recordExpression(contract, key)})::text) AS b, (${unrepresentable(table) ?? 'false'}) AS lossy FROM ${quote(schema)}.${quote(name)}${filter ? ' WHERE ' + filter : ''}) AS measured`), rows => ({rows: rows.length}));
      const rows = integer(measured[0].rows, 'row count'), recordBytes = integer(measured[0].bytes, 'byte total'), maxRowBytes = integer(measured[0].max_row, 'row size'), unrepresentableRows = integer(measured[0].lossy, 'guard count');
      // A page of n rows is "[" + rows joined by ", " + "]"; every table ends with one empty page "[]".
      const payloadBytes = recordBytes + 2 * rows + 2, rowLimit = rowLimitFor(table);
      const plannedLimit = rows ? Math.max(1, Math.min(rowLimit, Math.floor(pageBytes * 0.8 * rows / (recordBytes + 2 * rows)))) : rowLimit;
      tables.push({key, rows, recordBytes, maxRowBytes, unrepresentableRows, payloadBytes, rowLimit, plannedLimit, plannedPages: rows ? Math.ceil(rows / plannedLimit) + 1 : 1, statistics: stats.get(key) ?? null});
    }
    const totals = {tables: tables.length, rows: tables.reduce((n, t) => n + t.rows, 0), payloadBytes: tables.reduce((n, t) => n + t.payloadBytes, 0), plannedPages: tables.reduce((n, t) => n + t.plannedPages, 0)};
    const oversized = tables.filter(t => t.maxRowBytes + 2 > pageBytes).map(t => ({table: t.key, maxRowBytes: t.maxRowBytes}));
    const common = {...identity, auth, tables, totals};
    const lossy = tables.filter(t => t.unrepresentableRows > 0).map(t => ({table: t.key, rows: t.unrepresentableRows}));
    if (lossy.length) return finish({status: 'refused', reason: 'unrepresentable-value', ...common, unrepresentable: lossy});
    if (oversized.length) return finish({status: 'refused', reason: 'oversized-row', ...common, oversized});
    const beyond = totals.rows > COPY_MANIFEST_LIMITS.rows || totals.payloadBytes > COPY_MANIFEST_LIMITS.sourceBytes || totals.plannedPages > COPY_MANIFEST_LIMITS.pages || tables.some(t => t.plannedPages > COPY_MANIFEST_LIMITS.tablePages);
    if (beyond) return finish({status: 'refused', reason: 'copy-manifest-bound', ...common});

    // Estimate of bytes received: exact payload, plus framing per call, plus the
    // Auth manifest and session setup. The reserve keeps the last admitted call
    // inside the budget, because every call is reserved at its worst case.
    const plannedCalls = totals.plannedPages + Math.ceil(totals.plannedPages / 10) + 2 * tables.length + 8;
    const exportBytes = Math.ceil(totals.payloadBytes * 1.01) + 256 * plannedCalls + 512 + 40 * auth.identities + 160 * auth.events + 100 * auth.orphanProfiles + SOURCE_LIMITS.sessionReserve;
    return finish({status: 'planned', ...common, totals: {...totals, plannedCalls}, estimate: {exportBytes, reserveBytes: pageBytes + SOURCE_LIMITS.callReserve}});
  };
  meter.openSession(fields);
  let outcome;
  try { outcome = await source.snapshot(inspect); }
  finally {
    try { await source.end?.(); } catch { /* the ledger is settled regardless */ }
    meter.closeSession();
  }
  const spent = meter.total(), plan = {...base, ...outcome.plan, source: {planBytes: spent - spentBefore, spentBytes: spent}, createdAt: new Date().toISOString()};
  if (plan.status === 'planned') {
    plan.estimate.requiredBudgetBytes = spent + plan.estimate.exportBytes + plan.estimate.reserveBytes;
    plan.fitsBudget = maxSourceBytes === null ? null : plan.estimate.requiredBudgetBytes <= maxSourceBytes;
  }
  return {plan: {...plan, hash: hashOf(plan)}, ...outcome.extra};
}

const tableDirectory = (index, key) => String(index + 1).padStart(3, '0') + '-' + key.replace(/[^A-Za-z0-9_.-]/g, '_');
export const pageArtifact = (snapshotId, directory, index) => `snapshots/${snapshotId}/pages/${directory}/${String(index).padStart(6, '0')}.json`;

/**
 * One READ ONLY, REPEATABLE READ transaction for the Auth manifest and every
 * table. Any failure marks the snapshot directory failed; it is never resumed.
 */
export async function exportSnapshot({workDir, source, catalog, plan, pins, previousGeneration, maxSourceBytes, statementTimeoutMs, lockTimeoutMs, hooks = {}}) {
  const contract = createContract(catalog), {snapshotId} = pins, root = 'snapshots/' + snapshotId, pageBytes = plan.pageBytes;
  const meter = createMeter({workDir, source, maxSourceBytes}), fields = {phase: 'export', snapshotId}, spentBefore = meter.total(), started = Date.now();
  const queries = catalogQueries(), seedSql = readFileSync(new URL('./source-auth-seed.sql', import.meta.url), 'utf8');
  workDir.writeNew(root + '/export.json', {version: 1, snapshotId, planId: plan.planId, planHash: plan.hash, pins, previousGeneration, pageBytes, maxChunkBytes: MAX_CHUNK_BYTES, maxSourceBytes, startedAt: new Date().toISOString()});
  let calls = 0;
  const counted = {call: (callFields, maxBytes, send, measure) => { calls++; return meter.call(callFields, maxBytes, send, measure); }};
  const call = (extra, maxBytes, send, measure) => counted.call({...fields, ...extra}, maxBytes, send, measure);
  const closeSession = async () => {
    try { await source.end?.(); } catch { /* the ledger is settled regardless */ }
    meter.closeSession();
  };
  try {
    meter.openSession(fields);
    const sealed = await source.snapshot(async tx => {
      const snapshot = await openSnapshot(tx, counted, fields, {statementTimeoutMs, lockTimeoutMs});
      await hooks.afterSnapshot?.();
      // Schema drift gate inside the snapshot: the digest must be the one the plan validated.
      const digest = await call({call: 'catalog-digest'}, SOURCE_LIMITS.callReserve, () => tx.query(queries.digest), rows => ({rows: rows.length}));
      if (digest.length !== 1 || digest[0].digest !== plan.sourceCatalogDigest) throw new CopyRunError('source catalog changed since the plan; make a new plan', {}, {status: 'refused'});
      workDir.writeNew(root + '/snapshot.json', {version: 1, snapshotId, ...snapshot, sourceCatalogDigest: digest[0].digest});

      const seeded = await call({call: 'auth-manifest'}, SOURCE_LIMITS.authManifestBytes + SOURCE_LIMITS.callReserve,
        () => tx.query(seedSql, [pins.sourceId, pins.namespace, pins.generation, snapshotId, pins.catalogHash, previousGeneration]),
        rows => ({rows: rows.length, payloadBytes: rows.length === 1 ? Buffer.byteLength(JSON.stringify([rows[0].manifest, rows[0].orphans])) : 0}));
      // Zero rows means refused (not a read-only repeatable-read snapshot, or more than the bounded identities/orphans).
      if (seeded.length !== 1 || !seeded[0].manifest || typeof seeded[0].manifest !== 'object' || !Array.isArray(seeded[0].orphans)) throw new CopyRunError('source refused the Auth identity manifest (snapshot or bound)', {}, {status: 'refused'});
      const unconfirmed = integer(seeded[0].unconfirmed_profiles, 'unconfirmed count');
      // Only profiles whose Auth user no longer exists are decided (treated as deleted). A live but unconfirmed or
      // soft-deleted Auth user with a profile needs its own decision: never silently barred.
      if (unconfirmed !== 0) throw new CopyRunError('a profile references an Auth user that exists but is unconfirmed or soft-deleted; the historical-orphan decision covers only Auth users that no longer exist', {unconfirmedProfiles: unconfirmed}, {status: 'refused'});
      const authManifest = seeded[0].manifest, orphans = seeded[0].orphans;
      if (['sourceId', 'namespace', 'generation', 'snapshotId', 'catalogHash'].some(k => authManifest[k] !== pins[k]) || !Array.isArray(authManifest.identities) || !Array.isArray(authManifest.events) || authManifest.events.length !== 0) throw new CopyRunError('source returned a mismatched Auth identity manifest', {}, {status: 'failed'});
      let orphanSummary;
      try { orphanSummary = copyOrphanSummary(orphans, authManifest.identities); }
      catch (error) { throw new CopyRunError('source returned an invalid historical-orphan list', {}, {status: 'failed', cause: error}); }
      workDir.writeNew(root + '/auth-manifest.json', authManifest);
      // The orphan Auth and profile UUIDs live only in this private artifact; everything else holds counts and its hash.
      workDir.writeNew(root + '/auth-orphans.json', {version: 1, snapshotId, orphans: normalizeCopyOrphans(orphans)});

      const order = dependencyOrder(catalog).tables, tables = [];
      for (const [position, key] of order.entries()) {
        const table = contract.tables.find(t => t.key === key), planned = plan.tables.find(t => t.key === key), directory = tableDirectory(position, key), rowLimit = rowLimitFor(table);
        let after = null, limit = Math.min(planned?.plannedLimit ?? rowLimit, rowLimit), index = 0, sequence = 0, previousPageHash = null, previousChunkHash = null, rows = 0, payloadBytes = 0;
        for (;;) {
          const query = createExportQuery(contract, key, {after, limit, maxBytes: pageBytes});
          const out = await call({call: 'page', table: key}, pageBytes + SOURCE_LIMITS.callReserve, () => tx.query(query.sql, query.params),
            result => ({rows: integer(result[0]?.rows ?? 0, 'page row count'), payloadBytes: result[0]?.payload === null ? 0 : integer(result[0]?.bytes ?? 0, 'page size'), ...(result[0]?.payload === null ? {withheld: true} : {})}));
          if (out.length !== 1) throw new CopyRunError('source returned an invalid page', {table: key}, {status: 'failed'});
          const count = integer(out[0].rows, 'page row count'), bytes = integer(out[0].bytes, 'page size'), payload = out[0].payload;
          if (payload === null) {
            // Over the byte cap: the source withheld the rows. Ask for fewer; one row that is still too large stops the export.
            if (limit === 1 || count <= 1) {
              const from = query.sql.indexOf(' AS record FROM ') + ' AS record'.length, to = query.sql.lastIndexOf(' LIMIT $');
              const lookup = `SELECT jsonb_build_array(${table.primaryKey.map(column => quote(column) + '::text').join(',')}) AS key` + query.sql.slice(from, to) + ' LIMIT 1';
              const found = await call({call: 'oversized-key', table: key}, 8192 + SOURCE_LIMITS.callReserve, () => tx.query(lookup, query.params.slice(0, -2)), result => ({rows: result.length}));
              const primaryKey = found[0]?.key ?? null;
              throw new CopyRunError('oversized row; the transfer foundation cannot split or discard a field', {table: key, keySha256: hashOf(primaryKey), rowBytes: bytes, pageBytes}, {status: 'failed', privateDetail: {table: key, primaryKeyColumns: table.primaryKey, primaryKey, rowBytes: bytes, pageBytes}});
            }
            limit = Math.max(1, Math.min(limit - 1, Math.floor(pageBytes * 0.8 * count / bytes)));
            continue;
          }
          if (!Array.isArray(payload) || payload.length !== count || count > limit || bytes < 2 || bytes > pageBytes) throw new CopyRunError('source returned an invalid page', {table: key}, {status: 'failed'});
          let chunkHash = null;
          if (count) {
            // Validate immediately: a value the target contract cannot hold must stop the export, not the import.
            let chunk;
            try { chunk = prepareChunk(contract, {snapshotId, catalogHash: pins.catalogHash, table: key, sequence, previousHash: previousChunkHash, rows: payload, maxChunkBytes: MAX_CHUNK_BYTES}); }
            catch (error) {
              // A value the contract cannot hold exactly is refused, never altered: table and column named, key hashed.
              if (error instanceof TransferValueError) throw new CopyRunError('a source value cannot be carried exactly: ' + error.message, {table: key, column: error.column, keySha256: error.keySha256, page: index}, {status: 'failed', cause: error, privateDetail: {table: key, column: error.column, primaryKeyColumns: table.primaryKey, primaryKey: error.primaryKey}});
              throw new CopyRunError('source page does not satisfy the transfer contract', {table: key, page: index}, {status: 'failed', cause: error});
            }
            if (chunk.statements.length + 1 > SOURCE_LIMITS.batchStatements) throw new CopyRunError('page exceeds one bounded D1 batch', {table: key, page: index}, {status: 'failed'});
            chunkHash = chunk.hash;
          }
          const core = {version: 1, snapshotId, catalogHash: pins.catalogHash, sourceSnapshot: snapshot.sourceSnapshot, table: key, index, after, limit, maxBytes: pageBytes, result: {rows: count, bytes, payload}, chunkHash, previousPageHash};
          const hash = hashOf(core);
          workDir.writeNew(pageArtifact(snapshotId, directory, index), {...core, hash});
          previousPageHash = hash; payloadBytes += bytes; index++;
          if (!count) break;
          rows += count; previousChunkHash = chunkHash; sequence++;
          after = table.primaryKey.map(column => payload.at(-1)[column]);
          limit = Math.max(1, Math.min(rowLimit, Math.floor(pageBytes * 0.8 * count / bytes)));
        }
        tables.push({key, directory, pages: index, rows, payloadBytes, headHash: previousPageHash});
      }
      return {snapshot, authManifest, orphanSummary, tables};
    });
    await closeSession();
    const totals = {tables: sealed.tables.length, rows: sealed.tables.reduce((n, t) => n + t.rows, 0), pages: sealed.tables.reduce((n, t) => n + t.pages, 0), payloadBytes: sealed.tables.reduce((n, t) => n + t.payloadBytes, 0), calls, sourceBytes: meter.total() - spentBefore};
    const core = {version: 1, snapshotId, planId: plan.planId, pins: {...pins, sourceSnapshot: sealed.snapshot.sourceSnapshot}, previousGeneration, authManifestHash: hashOf(sealed.authManifest), identities: sealed.authManifest.identities.length, events: sealed.authManifest.events.length, orphanProfiles: sealed.orphanSummary.excludedProfiles, orphanTombstones: sealed.orphanSummary.tombstonedAuthIds, authOrphansHash: sealed.orphanSummary.setHash, pageBytes, maxChunkBytes: MAX_CHUNK_BYTES, tables: sealed.tables, totals, spentSourceBytes: meter.total(), elapsedMs: Date.now() - started, completedAt: new Date().toISOString()};
    const seal = {...core, hash: hashOf(core)};
    workDir.writeNew(root + '/COMPLETE.json', seal);
    return seal;
  } catch (error) {
    const safe = error instanceof CopyRunError ? error : new CopyRunError('export failed', {}, {status: 'failed', cause: error});
    await closeSession();
    // The snapshot is gone with its transaction; a new snapshot id is required.
    try {
      workDir.writeNew(root + '/FAILED.json', {version: 1, snapshotId, reason: safe.reason, fields: safe.fields, private: safe.privateDetail, sourceBytes: meter.total() - spentBefore, spentSourceBytes: meter.total(), failedAt: new Date().toISOString()});
    } catch { /* the original failure is what matters */ }
    safe.fields = {...safe.fields, snapshotId, snapshotState: 'failed', detail: root + '/FAILED.json', spentSourceBytes: meter.total()};
    throw safe;
  }
}

export function validPins({sourceId, namespace, generation, snapshotId, previousGeneration}) {
  if (!UUID.test(sourceId ?? '') || !UUID.test(generation ?? '')) throw new CopyRunError('source id and generation must be lowercase UUIDs', {}, {status: 'usage'});
  if (!/^[-A-Za-z0-9_]{1,100}$/.test(namespace ?? '')) throw new CopyRunError('invalid namespace', {}, {status: 'usage'});
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(snapshotId ?? '')) throw new CopyRunError('invalid snapshot id', {}, {status: 'usage'});
  if (previousGeneration !== null && (!UUID.test(previousGeneration) || previousGeneration === generation)) throw new CopyRunError('invalid previous generation', {}, {status: 'usage'});
}
