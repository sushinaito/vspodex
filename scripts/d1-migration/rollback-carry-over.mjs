#!/usr/bin/env node
/**
 * R2 rollback carry-over: today's quota, daily-job and notification state from
 * the D1 application database into PostgreSQL (D1 cutover plan prerequisite S5;
 * docs/runbook-d1-rollback-carry-over.md).
 *
 *   node scripts/d1-migration/rollback-carry-over.mjs capture --out <absolute private file>
 *   node scripts/d1-migration/rollback-carry-over.mjs carry [--capture <file>] [--expect-namespace <ns>] [--apply]
 *
 *   capture  read D1 through the signed transport (one request, SELECT only) into a private file
 *   carry    print the per-table diff against PostgreSQL (dry run, the default);
 *            --apply writes it in one transaction and refuses while PostgreSQL is read-only.
 *            The D1 read must come from the expected namespace (--expect-namespace, else
 *            D1_COPY_TARGET_NAMESPACE): staging D1 is a copy of production and shares its PostgreSQL.
 *
 * Two steps because an R2 rollback deploys the closed-transport web version
 * (plan §6 step 3) before it unfreezes PostgreSQL (step 5): D1 is readable only
 * before PostgreSQL is writable. Without --capture, `carry` reads D1 live.
 *
 * Merge rules, from the writers (packages/db, apps/worker) and their D1 ports:
 * D1 began as a copy of frozen PostgreSQL, so each D1 counter of the current
 * Pacific quota day is PostgreSQL's plus what D1 spent. A row of that day takes
 * the larger of each counter and never a smaller one; a reusable row still on
 * an older day is replaced, as the application's own day reset does; a missing
 * row is inserted. A daily-job slot of the last 24 hours (each job's current
 * slot) takes D1's state unless PostgreSQL holds a later slot. Today's outbox
 * rows are inserted when missing (pending ones may still be announced, settled
 * ones keep the one-announcement-per-stream record) and a row PostgreSQL holds
 * pending that D1 settled is settled. Nothing of another day is read or written.
 *
 * Connection details come from environment variables only and are never printed:
 *   D1_COPY_TARGET_URL / _NAMESPACE / _SECRET   the copy tool's signed D1 transport
 *   D1_ROLLBACK_POSTGRES_URL                     PostgreSQL, as the application role
 * The tool reads no .env file and prints counts, counters, ids and hashes only.
 */
import {closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CopyRunError, hashOf, insideGitWorktree, sha256} from './copy-run-workdir.mjs';
import {TARGET_ENV} from './copy-run-target.mjs';

export const POSTGRES_ENV = 'D1_ROLLBACK_POSTGRES_URL';
export const CARRY_LIMITS = Object.freeze({
  turnoverGuardMs: 5 * 60_000, captureMaxAgeMs: 6 * 3_600_000, captureFutureMs: 2 * 60_000, clockSkewMs: 120_000,
  jobWindowMs: 24 * 3_600_000, captureBytes: 4 * 1024 * 1024, lockTimeout: '3s', statementTimeout: '30s',
  // Error texts are cut to this: at every row cap, even at 6 JSON bytes a character, the one D1 read stays under 4 MiB.
  lastErrorChars: 500,
});
const TRUNCATED = ' …[truncated by the D1 rollback carry-over]';

/**
 * Reusable admission rows of the Pacific quota day: every YouTube admission,
 * budget and observation ledger, and the Gemini request budget (same day, same
 * reuse). Twitch counters run on the UTC day and are not carried.
 */
const BUDGETS = [
  {name: 'youtube_admission_day', key: ['usage_date'], counters: ['ordinary', 'comments', 'status', 'search'], follow: ['last_key_suffix'], stamp: 'updated_at', cap: 1},
  {name: 'youtube_quota_usage', key: ['usage_date', 'api_key_suffix'], counters: ['units_used', 'calls_count'], stamp: 'updated_at', cap: 64},
  {name: 'youtube_comments_budget', key: ['id'], counters: ['units_reserved'], cap: 1},
  {name: 'watch_youtube_status_budget', key: ['id'], counters: ['units_reserved'], stamp: 'updated_at', cap: 1},
  {name: 'youtube_live_refresh_budget', key: ['id'], counters: ['units_reserved'], stamp: 'updated_at', cap: 1},
  {name: 'clip_rss_fallback_budget', key: ['id'], counters: ['units_reserved', 'sweep_units_reserved'], stamp: 'updated_at', cap: 1},
  {name: 'reverse_collaborator_budget', key: ['id'], counters: ['lookups', 'searches', 'ordinary'], cap: 1},
  {name: 'external_refresh_viewer_budget', key: ['platform'], only: {platform: 'youtube'}, counters: ['units_reserved'], cap: 1},
  {name: 'llm_request_budget', key: ['model'], counters: ['requests_reserved'], stamp: 'updated_at', cap: 32},
];
const JOBS = 'public.worker_job_run', OUTBOX = 'public.notification_outbox', CONTROL = 'public.youtube_status_control';
const JOB_CAP = 64, OUTBOX_CAP = 1000;
const QUOTA_TABLES = BUDGETS.map(spec => 'public.' + spec.name);
const ROW_CAPS = Object.freeze(Object.fromEntries([...BUDGETS.map(spec => ['public.' + spec.name, spec.cap]), [JOBS, JOB_CAP], [OUTBOX, OUTBOX_CAP]]));
const LOCKED = [...BUDGETS.map(spec => 'public.' + spec.name), JOBS, OUTBOX].sort();

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/, DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const canonical = ms => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const pgStamp = column => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const keyRef = value => 'key-' + sha256(value).slice(0, 12);
const later = (a, b) => (a === null || b > a ? b : a);

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const tools = () => createRequire(createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('wrangler/package.json'));
let runtime;
/** The project's own Pacific calendar and signed D1 client, bundled once per process. */
function loadRuntime() {
  return runtime ??= (async () => {
    const built = await tools()('esbuild').build({
      stdin: {resolveDir: repoRoot, contents: "export {youtubeAdmissionCalendar} from './packages/db/src/d1/youtube-admission.ts';export {createRemoteD1} from './packages/db/src/d1/remote.ts';"},
      bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
    });
    return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
  })();
}

const COMMANDS = {capture: {values: ['out'], flags: []}, carry: {values: ['capture', 'expect-namespace'], flags: ['apply']}};
const USAGE = 'usage: rollback-carry-over.mjs capture --out <absolute file> | carry [--capture <absolute file>] [--expect-namespace <ns>] [--apply]';
const usage = reason => new CopyRunError(reason, {usage: USAGE}, {status: 'usage'});

function parse(argv) {
  const [command, ...rest] = argv, spec = COMMANDS[command];
  if (!spec) throw usage('unknown command');
  const values = {}, flags = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : null;
    if (name !== null && /url|secret|password|token|dsn/i.test(name)) throw usage('connection details are read from environment variables only, never from arguments');
    if (name !== null && spec.flags.includes(name)) { flags[name] = true; continue; }
    if (name === null || !spec.values.includes(name) || i + 1 >= rest.length || Object.hasOwn(values, name)) throw usage('unknown, repeated or incomplete option');
    values[name] = rest[++i];
  }
  if (command === 'capture' && !values.out) throw usage('--out is required');
  for (const name of ['out', 'capture']) if (values[name] !== undefined && !isAbsolute(values[name])) throw usage(`--${name} must be an absolute path`);
  return {command, values, flags};
}

/** The current Pacific quota day, refused near its turnover, and the job-slot window ending now. */
async function calendarAt(now) {
  const {youtubeAdmissionCalendar} = await loadRuntime();
  const calendar = youtubeAdmissionCalendar(now), at = now.valueOf();
  if (at - calendar.lo < CARRY_LIMITS.turnoverGuardMs || calendar.hi - at <= CARRY_LIMITS.turnoverGuardMs) {
    throw new CopyRunError('too close to the Pacific quota-day turnover; the day being carried could change mid-run', {
      turnover: canonical(at - calendar.lo < CARRY_LIMITS.turnoverGuardMs ? calendar.lo : calendar.hi),
      waitUntil: canonical((at - calendar.lo < CARRY_LIMITS.turnoverGuardMs ? calendar.lo : calendar.hi) + CARRY_LIMITS.turnoverGuardMs),
    });
  }
  return {day: calendar.day, window: {quotaDayStart: canonical(calendar.lo), quotaDayEnd: canonical(calendar.hi),
    jobSlotsAfter: canonical(at - CARRY_LIMITS.jobWindowMs), jobSlotsThrough: canonical(at)}};
}

// ---- values ----------------------------------------------------------------------------------------------------

function invalid(table, column) { return new CopyRunError('a value this tool cannot carry was read', {table, column}, {status: 'failed'}); }
const int = (value, table, column) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 0 || n > 2_147_483_647) throw invalid(table, column);
  return n;
};
const text = (value, table, column, {nullable = false} = {}) => {
  if (value === null && nullable) return null;
  if (typeof value !== 'string' || !value || value.length > 200 || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) throw invalid(table, column);
  return value;
};
/**
 * last_error is a diagnostic nothing reads back, stored unbounded (error.message, '' included):
 * it is cut and made storable, never a reason to refuse. Both reads already return at most
 * lastErrorChars + 1 characters (SQLite's substr also stops at a NUL). Idempotent, so a capture
 * and a carried value compare equal on the next run.
 */
const diagnostic = (value, table, column) => {
  if (value === null) return null;
  if (typeof value !== 'string') throw invalid(table, column);
  const max = CARRY_LIMITS.lastErrorChars;
  return (value.length > max ? value.slice(0, max - TRUNCATED.length) + TRUNCATED : value).replaceAll('\0', '\uFFFD').toWellFormed();
};
const READ_ERROR_CHARS = CARRY_LIMITS.lastErrorChars + 1; // one more, so a cut text is seen as cut
const match = (value, pattern, table, column, nullable = false) => {
  if (value === null && nullable) return null;
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid(table, column);
  return value;
};
const oneOf = (value, allowed, table, column) => { if (!allowed.includes(value)) throw invalid(table, column); return value; };

/** One budget row as both databases are read into it; `id` is the PostgreSQL singleton key. */
function budgetRow(spec, row) {
  const table = 'public.' + spec.name, out = {};
  for (const column of spec.key) out[column] = column === 'id' ? true : column === 'usage_date' ? match(row.usage_date, DAY, table, column) : text(row[column], table, column);
  out.usage_date = match(row.usage_date, DAY, table, 'usage_date');
  for (const column of spec.counters) out[column] = int(row[column], table, column);
  for (const column of spec.follow ?? []) out[column] = text(row[column], table, column, {nullable: true});
  if (spec.stamp) out[spec.stamp] = match(row[spec.stamp], STAMP, table, spec.stamp);
  return out;
}
function jobRow(row) {
  return {job_name: text(row.job_name, JOBS, 'job_name'), slot_at: match(row.slot_at, STAMP, JOBS, 'slot_at'), last_started_at: match(row.last_started_at, STAMP, JOBS, 'last_started_at'),
    last_finished_at: match(row.last_finished_at, STAMP, JOBS, 'last_finished_at', true), last_status: oneOf(row.last_status, ['running', 'ok', 'failed'], JOBS, 'last_status'),
    last_error: diagnostic(row.last_error, JOBS, 'last_error'), updated_at: match(row.updated_at, STAMP, JOBS, 'updated_at')};
}
function outboxRow(row) {
  const out = {id: match(row.id, UUID, OUTBOX, 'id'), stream_id: match(row.stream_id, UUID, OUTBOX, 'stream_id'), kind: oneOf(row.kind, ['live', 'scheduled'], OUTBOX, 'kind'),
    created_at: match(row.created_at, STAMP, OUTBOX, 'created_at'), settled_at: match(row.settled_at, STAMP, OUTBOX, 'settled_at', true),
    outcome: oneOf(row.outcome, [null, 'sent', 'skipped_stale', 'skipped_hidden', 'failed'], OUTBOX, 'outcome'), attempts: int(row.attempts, OUTBOX, 'attempts'),
    last_error: diagnostic(row.last_error, OUTBOX, 'last_error')};
  if ((out.settled_at === null) !== (out.outcome === null)) throw invalid(OUTBOX, 'settled_at');
  return out;
}
function controlRow(row) {
  return {mode: text(row.mode, CONTROL, 'mode'), strict_since: match(row.strict_since, DAY, CONTROL, 'strict_since', true),
    dispatch_paused: row.dispatch_paused === true || row.dispatch_paused === 1 || row.dispatch_paused === 'true'};
}

// ---- D1 --------------------------------------------------------------------------------------------------------

async function openD1(env, inject) {
  for (const variable of Object.values(TARGET_ENV)) {
    if (typeof env[variable] !== 'string' || !env[variable]) throw new CopyRunError('D1 connection is not configured', {variable});
  }
  const {createRemoteD1} = await loadRuntime();
  try {
    return {db: createRemoteD1({url: env[TARGET_ENV.url], namespace: env[TARGET_ENV.namespace], secret: env[TARGET_ENV.secret], ...(inject.fetch ? {fetch: inject.fetch} : {})}), namespace: env[TARGET_ENV.namespace]};
  } catch { throw new CopyRunError('D1 connection variables are invalid', {variables: Object.values(TARGET_ENV)}); }
}

/** Every read in one batch: one request, one consistent D1 snapshot, SELECT only, each bounded by its cap. */
async function readD1(db, {day, window}) {
  const reads = [
    ...BUDGETS.map(spec => {
      const columns = [...new Set([...spec.key.filter(c => c !== 'id'), 'usage_date', ...spec.counters, ...(spec.follow ?? []), ...(spec.stamp ? [spec.stamp] : [])])];
      const where = ['usage_date = ?', ...(spec.key.includes('id') ? ['id = 1'] : []), ...Object.entries(spec.only ?? {}).map(([c, v]) => `${c} = '${v}'`)];
      return {table: 'public.' + spec.name, cap: spec.cap, params: [day], parse: row => budgetRow(spec, row),
        sql: `SELECT ${columns.join(', ')} FROM public__${spec.name} WHERE ${where.join(' AND ')} ORDER BY ${columns[0]} LIMIT ${spec.cap + 1}`};
    }),
    {table: JOBS, cap: JOB_CAP, params: [window.jobSlotsAfter, window.jobSlotsThrough], parse: jobRow,
      sql: `SELECT job_name, slot_at, last_started_at, last_finished_at, last_status, substr(last_error, 1, ${READ_ERROR_CHARS}) AS last_error, updated_at FROM public__worker_job_run WHERE slot_at > ? AND slot_at <= ? ORDER BY job_name LIMIT ${JOB_CAP + 1}`},
    {table: OUTBOX, cap: OUTBOX_CAP, params: [window.quotaDayStart, window.quotaDayEnd], parse: outboxRow,
      sql: `SELECT id, stream_id, kind, created_at, settled_at, outcome, attempts, substr(last_error, 1, ${READ_ERROR_CHARS}) AS last_error FROM public__notification_outbox WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id LIMIT ${OUTBOX_CAP + 1}`},
    {table: CONTROL, cap: 1, params: [], parse: controlRow, sql: 'SELECT mode, strict_since, dispatch_paused FROM public__youtube_status_control WHERE id = 1 LIMIT 2'},
  ];
  for (const read of reads) if (!/^SELECT\b/.test(read.sql) || read.sql.includes(';')) throw new Error('carry-over D1 reads are single SELECT statements');
  let results;
  try { results = await db.batch(reads.map(read => db.prepare(read.sql).bind(...read.params))); }
  catch (cause) {
    throw new CopyRunError('the D1 read failed (transport closed, unreachable or refused); nothing was written. After rollback step 3 the transport is closed: use the capture taken before it', {}, {status: 'failed', cause});
  }
  if (!Array.isArray(results) || results.length !== reads.length) throw new CopyRunError('D1 returned an unexpected batch result', {}, {status: 'failed'});
  const rows = {};
  let rowsRead = 0, control = null;
  reads.forEach((read, i) => {
    const result = results[i];
    if (!result?.success || !Array.isArray(result.results)) throw new CopyRunError('D1 returned an unexpected batch result', {table: read.table}, {status: 'failed'});
    if (result.results.length > read.cap) throw new CopyRunError('a table holds more rows for today than this tool admits; nothing was written', {table: read.table, cap: read.cap});
    rowsRead += Number.isSafeInteger(result.meta?.rows_read) ? result.meta.rows_read : 0;
    const parsed = result.results.map(read.parse);
    if (read.table === CONTROL) control = parsed[0] ?? null;
    else rows[read.table] = parsed;
  });
  return {rows, control, d1: {requests: 1, statements: reads.length, rowsRead}};
}

// ---- capture file ----------------------------------------------------------------------------------------------

/** Writes the capture completely or not at all: every byte is written (a short
 * write advances, no progress fails), synced and read back before success; a
 * failed capture removes its own partial file. `write` is replaceable in tests. */
export function writeCapture(path, capture, {write = writeSync} = {}) {
  if (insideGitWorktree(path)) throw new CopyRunError('the capture file must be outside every git worktree');
  if (existsSync(path)) throw new CopyRunError('the capture file already exists; a capture is never replaced');
  const parent = dirname(path);
  if (!existsSync(parent) || !lstatSync(realpathSync(parent)).isDirectory()) throw new CopyRunError('the directory of the capture file does not exist');
  const body = JSON.stringify(capture);
  if (Buffer.byteLength(body) > CARRY_LIMITS.captureBytes) throw new CopyRunError('the capture exceeds its size bound', {maxBytes: CARRY_LIMITS.captureBytes});
  const bytes = Buffer.from(body);
  const fd = openSync(path, 'wx', 0o600);
  try {
    try {
      for (let offset = 0; offset < bytes.length;) {
        const written = write(fd, bytes, offset, bytes.length - offset);
        if (!Number.isSafeInteger(written) || written <= 0) throw new Error('no progress');
        offset += written;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (!readFileSync(path).equals(bytes)) throw new Error('read-back differs');
  } catch {
    try { unlinkSync(path); } catch { /* already gone */ }
    throw new CopyRunError('the capture could not be written completely; nothing was kept, capture again', {path});
  }
}

function readCapture(path, now) {
  let stat;
  try { stat = lstatSync(path); } catch { throw new CopyRunError('the capture file does not exist'); }
  if (!stat.isFile() || stat.size > CARRY_LIMITS.captureBytes) throw new CopyRunError('the capture is not a regular file within its size bound');
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new CopyRunError('the capture file is not valid JSON'); }
  const {sha256: recorded, ...body} = parsed ?? {};
  if (body.version !== 1 || body.tool !== 'd1-rollback-carry-over' || typeof recorded !== 'string') throw new CopyRunError('the file is not a carry-over capture');
  let actual;
  try { actual = hashOf(body); } catch { throw new CopyRunError('the capture was modified; capture again'); }
  if (actual !== recorded) throw new CopyRunError('the capture was modified; capture again', {sha256: actual});
  const capturedAt = Date.parse(body.capturedAt ?? ''), age = now.valueOf() - capturedAt;
  if (!STAMP.test(body.capturedAt ?? '') || !DAY.test(body.quotaDay ?? '') || !body.rows || typeof body.rows !== 'object') throw new CopyRunError('the file is not a carry-over capture');
  if (typeof body.source?.namespace !== 'string' || !body.source.namespace || body.source.namespace.length > 200) throw new CopyRunError('the file is not a carry-over capture');
  if (age > CARRY_LIMITS.captureMaxAgeMs) throw new CopyRunError('the capture is older than 6 hours; the carry-over applies only right after the rollback steps', {capturedAt: body.capturedAt});
  if (age < -CARRY_LIMITS.captureFutureMs) throw new CopyRunError('the capture is dated in the future; check this machine\'s clock', {capturedAt: body.capturedAt});
  // Values are revalidated exactly as a live read is.
  const rows = {};
  for (const spec of BUDGETS) rows['public.' + spec.name] = (body.rows['public.' + spec.name] ?? []).map(row => budgetRow(spec, row));
  rows[JOBS] = (body.rows[JOBS] ?? []).map(jobRow);
  rows[OUTBOX] = (body.rows[OUTBOX] ?? []).map(outboxRow);
  for (const [table, list] of Object.entries(rows)) if (list.length > ROW_CAPS[table]) throw new CopyRunError('a table holds more rows for today than this tool admits; nothing was written', {table, cap: ROW_CAPS[table]});
  return {rows, control: body.control ? controlRow(body.control) : null, namespace: body.source.namespace, quotaDay: body.quotaDay, capturedAt: body.capturedAt, sha256: recorded, ageSeconds: Math.round(age / 1000)};
}

// ---- PostgreSQL ------------------------------------------------------------------------------------------------

function openPostgres(env) {
  const value = env[POSTGRES_ENV];
  if (typeof value !== 'string' || !value) throw new CopyRunError('PostgreSQL connection is not configured', {variable: POSTGRES_ENV});
  let url;
  try { url = new URL(value); } catch { throw new CopyRunError('PostgreSQL connection variable is not a valid URL', {variable: POSTGRES_ENV}); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new CopyRunError('PostgreSQL connection variable is not a PostgreSQL URL', {variable: POSTGRES_ENV});
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  if (!loopback && !['require', 'verify-ca', 'verify-full'].includes(url.searchParams.get('sslmode') ?? '')) throw new CopyRunError('PostgreSQL connection must require TLS (sslmode)', {variable: POSTGRES_ENV});
  const postgres = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('postgres');
  // One connection, no pipelining (the Supavisor trap), no type introspection: every value is projected as text or int.
  return postgres(value, {max: 1, prepare: false, fetch_types: false, max_pipeline: 0, idle_timeout: 0, connect_timeout: 30, onnotice: () => {}, connection: {application_name: 'd1-rollback-carry-over'}});
}

/** Read-only state of the session, the server's view of the Pacific day, and its clock. */
async function inspectPostgres(sql, now) {
  const [row] = await sql.unsafe(`SELECT current_setting('default_transaction_read_only') AS default_ro, current_setting('transaction_read_only') AS ro,
    pg_is_in_recovery()::text AS recovery, ${pgStamp('now()')} AS server_now,
    to_char(($1::timestamptz AT TIME ZONE 'America/Los_Angeles')::date,'YYYY-MM-DD') AS pacific_day`, [now.toISOString()]);
  return {readOnly: row.default_ro === 'on' || row.ro === 'on' || row.recovery === 'true', pacificDay: row.pacific_day, serverNow: row.server_now};
}

const asJson = value => JSON.stringify(value);
/** An error PostgreSQL returned carries its SQLSTATE; a driver or socket error only its own code. */
const errorCode = error => error?.name === 'PostgresError' && typeof error.code === 'string' ? {sqlstate: error.code} : {code: typeof error?.code === 'string' ? error.code : null};
/** PostgreSQL rows for exactly the keys D1 named; nothing of another day is selected. */
async function readPostgres(tx, rows) {
  const pg = {};
  for (const spec of BUDGETS) {
    const table = 'public.' + spec.name, wanted = rows[table] ?? [];
    if (!wanted.length) { pg[table] = []; continue; }
    const params = [], where = spec.key.map(column => {
      if (column === 'id') return 'id';
      params.push(asJson([...new Set(wanted.map(r => r[column]))]));
      return `${column} IN (SELECT value${column === 'usage_date' ? '::date' : ''} FROM jsonb_array_elements_text($${params.length}::text::jsonb))`;
    });
    const columns = [...new Set([...spec.key.filter(c => c !== 'id'), 'usage_date', ...spec.counters, ...(spec.follow ?? [])])]
      .map(c => c === 'usage_date' ? `to_char(usage_date,'YYYY-MM-DD') AS usage_date` : spec.counters.includes(c) ? `${c}::int AS ${c}` : c);
    if (spec.stamp) columns.push(`${pgStamp(spec.stamp)} AS ${spec.stamp}`);
    const found = await tx.unsafe(`SELECT ${columns.join(', ')} FROM ${table} WHERE ${where.join(' AND ')} LIMIT ${spec.cap + 1}`, params);
    if (found.length > spec.cap) throw new CopyRunError('PostgreSQL holds more matching rows than this tool admits; nothing was written', {table, cap: spec.cap});
    pg[table] = found.map(row => budgetRow(spec, row));
  }
  const jobs = rows[JOBS] ?? [];
  pg[JOBS] = jobs.length ? (await tx.unsafe(`SELECT job_name, ${pgStamp('slot_at')} AS slot_at, ${pgStamp('last_started_at')} AS last_started_at, ${pgStamp('last_finished_at')} AS last_finished_at,
      last_status, left(last_error, ${READ_ERROR_CHARS}) AS last_error, ${pgStamp('updated_at')} AS updated_at FROM ${JOBS} WHERE job_name IN (SELECT value FROM jsonb_array_elements_text($1::text::jsonb)) LIMIT ${JOB_CAP + 1}`,
    [asJson(jobs.map(r => r.job_name))])).map(jobRow) : [];
  const outbox = rows[OUTBOX] ?? [];
  if (outbox.length) {
    const found = await tx.unsafe(`SELECT o.id::text AS id, o.stream_id::text AS stream_id, o.kind, ${pgStamp('o.created_at')} AS created_at, ${pgStamp('o.settled_at')} AS settled_at,
        o.outcome, o.attempts::int AS attempts, left(o.last_error, ${READ_ERROR_CHARS}) AS last_error FROM ${OUTBOX} o
      WHERE (o.stream_id, o.kind) IN (SELECT p.stream_id, p.kind FROM jsonb_to_recordset($1::text::jsonb) AS p(stream_id uuid, kind text))
         OR o.id IN (SELECT value::uuid FROM jsonb_array_elements_text($2::text::jsonb)) LIMIT ${2 * OUTBOX_CAP + 1}`,
    [asJson(outbox.map(r => ({stream_id: r.stream_id, kind: r.kind}))), asJson(outbox.map(r => r.id))]);
    pg[OUTBOX] = found.map(outboxRow);
    pg.streams = new Set((await tx.unsafe(`SELECT id::text AS id FROM public.stream WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text($1::text::jsonb))`,
      [asJson([...new Set(outbox.map(r => r.stream_id))])])).map(row => row.id));
  } else { pg[OUTBOX] = []; pg.streams = new Set(); }
  const [control] = await tx.unsafe(`SELECT mode, to_char(strict_since,'YYYY-MM-DD') AS strict_since, dispatch_paused::text AS dispatch_paused FROM ${CONTROL} WHERE id`);
  pg.control = control ? controlRow(control) : null;
  return pg;
}

/** Today's units as PostgreSQL's own admission accounting reads them (migration 0097), when the function exists. */
async function postgresAccounted(tx, day) {
  const [{present}] = await tx.unsafe("SELECT (to_regprocedure('public.youtube_accounted_units(date)') IS NOT NULL)::text AS present");
  if (present !== 'true') return null;
  const [{units}] = await tx.unsafe('SELECT public.youtube_accounted_units($1::text::date)::int AS units', [day]);
  return units === null ? null : int(units, CONTROL, 'youtube_accounted_units');
}
/** The same rule on the D1 rows read: the admission ledger from strict_since on, the observation ledger before it. */
function d1Accounted(source, day) {
  if (!source.control) return null;
  if (source.control.strict_since !== null && day >= source.control.strict_since) {
    const row = (source.rows['public.youtube_admission_day'] ?? []).find(r => r.usage_date === day);
    return row ? row.ordinary + row.status : 0;
  }
  return (source.rows['public.youtube_quota_usage'] ?? []).filter(r => r.usage_date === day).reduce((n, r) => n + r.units_used, 0);
}

// ---- plan ------------------------------------------------------------------------------------------------------

const printedKey = (spec, row) => Object.fromEntries(spec.key.map(c => [c, c === 'api_key_suffix' ? keyRef(row[c]) : row[c]]));
const printedCounters = (spec, row) => row && Object.fromEntries(['usage_date', ...spec.counters].map(c => [c, row[c]]));
const sameKey = (spec, a, b) => spec.key.every(c => a[c] === b[c]);

/** Timestamps and dates are bound as text: the driver would round a parameter typed timestamptz through Date (milliseconds). */
function budgetWrite(spec, row, action) {
  const table = 'public.' + spec.name, columns = [], values = [], params = [];
  const add = (column, value, cast) => { params.push(value); columns.push(column); values.push(`$${params.length}::${cast}`); };
  for (const column of spec.key) if (column !== 'id' && column !== 'usage_date') add(column, row[column], 'text');
  add('usage_date', row.usage_date, 'text::date');
  for (const column of spec.counters) add(column, row[column], 'integer');
  for (const column of spec.follow ?? []) add(column, row[column], 'text');
  if (spec.stamp) add(spec.stamp, row[spec.stamp], 'text::timestamptz');
  if (action === 'insert') {
    const keyed = spec.key.includes('id') ? [['id', 'true'], ...columns.map((c, i) => [c, values[i]])] : columns.map((c, i) => [c, values[i]]);
    return {sql: `INSERT INTO ${table} (${keyed.map(k => k[0]).join(', ')}) VALUES (${keyed.map(k => k[1]).join(', ')}) RETURNING 1`, params};
  }
  const where = spec.key.map(c => c === 'id' ? 'id' : `${c} = ${values[columns.indexOf(c)]}`);
  return {sql: `UPDATE ${table} SET ${columns.map((c, i) => `${c} = ${values[i]}`).join(', ')} WHERE ${where.join(' AND ')} RETURNING 1`, params};
}

function planBudget(spec, d1Rows, pgRows) {
  const entry = {d1Rows: d1Rows.length, insert: 0, update: 0, unchanged: 0, changes: []}, writes = [];
  for (const d1 of d1Rows) {
    const pg = pgRows.find(row => sameKey(spec, row, d1)) ?? null;
    let next = null, action = 'update';
    if (!pg) { next = d1; action = 'insert'; }
    else if (pg.usage_date < d1.usage_date) next = d1; // the application's own day reset
    else if (pg.usage_date === d1.usage_date) {
      const counters = Object.fromEntries(spec.counters.map(c => [c, Math.max(pg[c], d1[c])]));
      if (spec.counters.some(c => counters[c] !== pg[c])) {
        const d1Later = spec.stamp ? d1[spec.stamp] > pg[spec.stamp] : false;
        next = {...pg, ...counters};
        for (const column of spec.follow ?? []) next[column] = d1Later ? d1[column] : pg[column];
        if (spec.stamp) next[spec.stamp] = later(pg[spec.stamp], d1[spec.stamp]);
      }
    } // A later PostgreSQL day is never moved back.
    if (!next) { entry.unchanged++; continue; }
    entry[action]++;
    entry.changes.push({action, key: printedKey(spec, d1), before: pg ? printedCounters(spec, pg) : null, after: printedCounters(spec, next)});
    writes.push(budgetWrite(spec, next, action));
  }
  return {entry, writes};
}

const JOB_COLUMNS = ['slot_at', 'last_started_at', 'last_finished_at', 'last_status', 'last_error', 'updated_at'];
function planJobs(d1Rows, pgRows) {
  const entry = {d1Rows: d1Rows.length, insert: 0, update: 0, unchanged: 0, changes: []}, writes = [];
  const params = row => [row.job_name, row.slot_at, row.last_started_at, row.last_finished_at, row.last_status, row.last_error, row.updated_at];
  for (const d1 of d1Rows) {
    const pg = pgRows.find(row => row.job_name === d1.job_name) ?? null;
    const action = !pg ? 'insert' : pg.slot_at < d1.slot_at ? 'update'
      : pg.slot_at === d1.slot_at && d1.updated_at > pg.updated_at && JOB_COLUMNS.some(c => pg[c] !== d1[c]) ? 'update' : null;
    if (!action) { entry.unchanged++; continue; }
    entry[action]++;
    const shown = row => row && {slot_at: row.slot_at, last_status: row.last_status};
    entry.changes.push({action, key: {job_name: d1.job_name}, before: shown(pg), after: shown(d1)});
    writes.push(action === 'insert'
      ? {sql: `INSERT INTO ${JOBS} (job_name, slot_at, last_started_at, last_finished_at, last_status, last_error, updated_at) VALUES ($1::text, $2::text::timestamptz, $3::text::timestamptz, $4::text::timestamptz, $5::text, $6::text, $7::text::timestamptz) RETURNING 1`, params: params(d1)}
      : {sql: `UPDATE ${JOBS} SET slot_at = $2::text::timestamptz, last_started_at = $3::text::timestamptz, last_finished_at = $4::text::timestamptz, last_status = $5::text, last_error = $6::text, updated_at = $7::text::timestamptz WHERE job_name = $1::text RETURNING 1`, params: params(d1)});
  }
  return {entry, writes};
}

function planOutbox(d1Rows, pgRows, streams) {
  const entry = {d1Rows: d1Rows.length, insert: 0, settle: 0, unchanged: 0, missingStream: 0, missingStreamRows: [], changes: []}, writes = [];
  for (const d1 of d1Rows) {
    const pair = pgRows.find(row => row.stream_id === d1.stream_id && row.kind === d1.kind) ?? null;
    const sameId = pgRows.find(row => row.id === d1.id) ?? null;
    if (sameId && sameId !== pair) { entry.conflict = (entry.conflict ?? 0) + 1; continue; } // one id, two announcements: left alone
    if (!pair) {
      if (!streams.has(d1.stream_id)) { entry.missingStream++; if (entry.missingStreamRows.length < 20) entry.missingStreamRows.push({id: d1.id, stream_id: d1.stream_id, kind: d1.kind}); continue; }
      entry.insert++;
      entry.changes.push({action: 'insert', key: {id: d1.id}, stream_id: d1.stream_id, kind: d1.kind, after: {outcome: d1.outcome, settled_at: d1.settled_at}});
      writes.push({sql: `INSERT INTO ${OUTBOX} (id, stream_id, kind, created_at, settled_at, outcome, attempts, last_error) VALUES ($1::uuid, $2::uuid, $3::text, $4::text::timestamptz, $5::text::timestamptz, $6::text, $7::integer, $8::text) RETURNING 1`,
        params: [d1.id, d1.stream_id, d1.kind, d1.created_at, d1.settled_at, d1.outcome, d1.attempts, d1.last_error]});
    } else if (pair.settled_at === null && d1.settled_at !== null) {
      entry.settle++;
      entry.changes.push({action: 'settle', key: {id: pair.id}, stream_id: pair.stream_id, kind: pair.kind, after: {outcome: d1.outcome, settled_at: d1.settled_at}});
      writes.push({sql: `UPDATE ${OUTBOX} SET settled_at = $2::text::timestamptz, outcome = $3::text, attempts = GREATEST(attempts, $4::integer), last_error = $5::text WHERE id = $1::uuid AND settled_at IS NULL RETURNING 1`,
        params: [pair.id, d1.settled_at, d1.outcome, d1.attempts, d1.last_error]});
    } else entry.unchanged++; // settled rows never reopen
  }
  if (!entry.missingStreamRows.length) delete entry.missingStreamRows;
  return {entry, writes};
}

function plan(source, pg, {current}) {
  const tables = {}, writes = [];
  for (const spec of BUDGETS) {
    const table = 'public.' + spec.name;
    if (!current) continue;
    const {entry, writes: w} = planBudget(spec, source.rows[table] ?? [], pg[table]);
    tables[table] = entry; writes.push(...w);
  }
  const jobs = planJobs(source.jobs, pg[JOBS]);
  tables[JOBS] = jobs.entry; writes.push(...jobs.writes);
  if (current) { const outbox = planOutbox(source.rows[OUTBOX] ?? [], pg[OUTBOX], pg.streams); tables[OUTBOX] = outbox.entry; writes.push(...outbox.writes); }
  const totals = {insert: 0, update: 0, settle: 0};
  for (const entry of Object.values(tables)) for (const k of Object.keys(totals)) totals[k] += entry[k] ?? 0;
  return {tables, writes, totals: {...totals, writes: writes.length}};
}

// ---- commands --------------------------------------------------------------------------------------------------

async function capture(values, {env, inject, now}) {
  const target = values.out;
  if (insideGitWorktree(target)) throw new CopyRunError('the capture file must be outside every git worktree');
  if (existsSync(target)) throw new CopyRunError('the capture file already exists; a capture is never replaced');
  // Checked again when writing; here so a wrong path never costs a hosted read.
  if (!existsSync(dirname(target))) throw new CopyRunError('the directory of the capture file does not exist');
  const calendar = await calendarAt(now), {db, namespace} = await openD1(env, inject);
  const read = await readD1(db, calendar);
  const body = {version: 1, tool: 'd1-rollback-carry-over', capturedAt: canonical(now.valueOf()), quotaDay: calendar.day, window: calendar.window,
    source: {transport: 'remote', namespace}, d1: read.d1, control: read.control, rows: read.rows};
  const digest = hashOf(body);
  writeCapture(target, {...body, sha256: digest});
  return {status: 'captured', file: target, quotaDay: calendar.day, capturedAt: body.capturedAt, window: calendar.window,
    rows: Object.fromEntries(Object.entries(read.rows).map(([table, list]) => [table, list.length])), d1: read.d1, sha256: digest, bounds: {rowCaps: ROW_CAPS}};
}

async function carry(values, flags, {env, inject, now}) {
  const sql = openPostgres(env);
  try {
    const calendar = await calendarAt(now);
    let source;
    if (values.capture) source = readCapture(values.capture, now);
    else {
      const {db, namespace} = await openD1(env, inject), read = await readD1(db, calendar);
      source = {rows: read.rows, control: read.control, namespace, quotaDay: calendar.day, capturedAt: canonical(now.valueOf()), sha256: null, ageSeconds: 0, d1: read.d1};
    }
    // Staging D1 is a copy of production and shares production PostgreSQL: a read from any D1
    // but the intended one would carry its job slots and announcements into production.
    const expected = values['expect-namespace'] ?? (env[TARGET_ENV.namespace] || null);
    if (expected === null) throw new CopyRunError('set D1_COPY_TARGET_NAMESPACE or pass --expect-namespace: the D1 a capture came from is checked before anything is planned', {captureNamespace: source.namespace});
    if (source.namespace !== expected) {
      throw new CopyRunError('the D1 read comes from a different namespace than expected; nothing was planned or written', {captureNamespace: source.namespace, expectedNamespace: expected});
    }
    // Quota rows and the outbox belong to the capture's Pacific day; job slots to the 24 hours ending now.
    const current = source.quotaDay === calendar.day;
    source.jobs = (source.rows[JOBS] ?? []).filter(row => row.slot_at > calendar.window.jobSlotsAfter && row.slot_at <= calendar.window.jobSlotsThrough);
    const keyed = current ? {...source.rows, [JOBS]: source.jobs} : {[JOBS]: source.jobs};

    const session = await inspectPostgres(sql, now);
    if (session.pacificDay !== calendar.day) throw new CopyRunError('PostgreSQL and this machine disagree on the Pacific quota day; nothing was written', {postgresDay: session.pacificDay, quotaDay: calendar.day});
    if (!inject.now && Math.abs(Date.parse(session.serverNow) - now.valueOf()) > CARRY_LIMITS.clockSkewMs) throw new CopyRunError('this machine\'s clock differs from PostgreSQL\'s by more than two minutes; nothing was written');
    if (flags.apply && session.readOnly) {
      throw new CopyRunError('PostgreSQL is still read-only (default_transaction_read_only is on for this role, or the server is a replica): run the unfreeze block of the cutover plan §6 first; this tool never overrides the freeze', {});
    }

    let result;
    const accounted = {};
    const run = async tx => {
      const pg = await readPostgres(tx, keyed);
      if (current) accounted.before = await postgresAccounted(tx, calendar.day);
      result = {...plan(source, pg, {current}), control: pg.control};
    };
    if (!flags.apply) await sql.begin('isolation level repeatable read read only', run);
    else {
      let committing = false;
      try {
        await sql.begin(async tx => {
          await tx.unsafe(`SET LOCAL lock_timeout = '${CARRY_LIMITS.lockTimeout}'`);
          await tx.unsafe(`SET LOCAL statement_timeout = '${CARRY_LIMITS.statementTimeout}'`);
          const [{ro}] = await tx.unsafe("SELECT current_setting('transaction_read_only') AS ro");
          if (ro === 'on') throw new CopyRunError('PostgreSQL is still read-only: run the unfreeze block of the cutover plan §6 first; this tool never overrides the freeze');
          // Writers of these tables wait (or fail closed) for the few milliseconds of this transaction.
          await tx.unsafe(`LOCK TABLE ${LOCKED.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
          await run(tx);
          for (const write of result.writes) {
            const done = await tx.unsafe(write.sql, write.params);
            if (done.length !== 1) throw new CopyRunError('a planned write did not apply to exactly one row; the transaction was rolled back', {}, {status: 'failed'});
          }
          if (current) accounted.after = await postgresAccounted(tx, calendar.day);
          // postgres.js sends COMMIT only once this callback resolves: an error from here on may follow a commit.
          committing = true;
        });
      } catch (error) {
        if (committing) {
          throw new CopyRunError('COMMIT was sent but not acknowledged: the carry-over applied in full or not at all. Run the dry run: "nothing-to-do" means it applied; otherwise run --apply again',
            errorCode(error), {status: 'unknown', cause: error});
        }
        if (error instanceof CopyRunError) throw error;
        if (error?.code === '25006') throw new CopyRunError('PostgreSQL is still read-only: run the unfreeze block of the cutover plan §6 first; nothing was written');
        // COMMIT was never sent, so the server rolls the transaction back, also when the connection is lost.
        throw new CopyRunError(error?.code === '55P03' ? 'a table lock was not granted in time; the transaction was rolled back and nothing was written' : 'the PostgreSQL transaction failed and was rolled back; nothing was written',
          errorCode(error), {status: 'failed', cause: error});
      }
    }

    const warnings = [];
    if (source.control && result.control && (source.control.mode !== result.control.mode || source.control.strict_since !== result.control.strict_since || source.control.dispatch_paused !== result.control.dispatch_paused)) {
      warnings.push({code: 'youtube-status-control-differs', note: 'D1 and PostgreSQL select different YouTube accounting; not carried, decide by hand', d1: source.control, postgres: result.control});
    }
    return {
      status: result.writes.length === 0 ? 'nothing-to-do' : flags.apply ? 'applied' : 'planned', apply: Boolean(flags.apply), quotaDay: calendar.day, window: calendar.window,
      capture: {from: values.capture ? 'file' : 'd1', namespace: source.namespace, capturedAt: source.capturedAt, quotaDay: source.quotaDay, sha256: source.sha256, ageSeconds: source.ageSeconds, ...(source.d1 ? {d1: source.d1} : {})},
      postgres: {readOnly: session.readOnly, pacificDay: session.pacificDay},
      tables: result.tables, totals: result.totals,
      ...(current ? {quota: {d1AccountedUnits: d1Accounted(source, calendar.day), postgresAccountedUnits: accounted}} : {}),
      ...(current ? {} : {skipped: {reason: 'quota-day-turned-over', capturedDay: source.quotaDay, tables: [...QUOTA_TABLES, OUTBOX]}}),
      ...(warnings.length ? {warnings} : {}),
      bounds: {rowCaps: ROW_CAPS, turnoverGuardMinutes: CARRY_LIMITS.turnoverGuardMs / 60_000, captureMaxAgeHours: CARRY_LIMITS.captureMaxAgeMs / 3_600_000, jobWindowHours: CARRY_LIMITS.jobWindowMs / 3_600_000, lastErrorChars: CARRY_LIMITS.lastErrorChars},
    };
  } finally {
    try { await sql.end({timeout: 5}); } catch { /* closing is best effort */ }
  }
}

/** Run one command. Returns {exitCode, output}; `inject` lets tests supply a fetch for the transport and a clock. */
export async function run(argv, {env = process.env, inject = {}} = {}) {
  const previousUmask = process.umask(0o077);
  let command = argv[0] ?? null;
  try {
    const parsed = parse(argv), now = inject.now ?? new Date();
    command = parsed.command;
    const output = command === 'capture' ? await capture(parsed.values, {env, inject, now}) : await carry(parsed.values, parsed.flags, {env, inject, now});
    return {exitCode: 0, output: {command, ...output}};
  } catch (error) {
    // A driver or database message can quote row values: only its code (SQLSTATE or socket error) is printed.
    const safe = error instanceof CopyRunError ? error : new CopyRunError('internal failure (database connection or query)', {code: typeof error?.code === 'string' ? error.code : null, error: error?.name ?? null}, {status: 'failed', cause: error});
    return {exitCode: safe.status === 'usage' ? 2 : 1, output: {command, status: safe.status, reason: safe.reason, ...safe.fields}};
  } finally {
    process.umask(previousUmask);
  }
}

async function main() {
  const {exitCode, output} = await run(process.argv.slice(2));
  (exitCode === 0 ? process.stdout : process.stderr).write(JSON.stringify(output) + '\n');
  process.exitCode = exitCode;
}

const invoked = (() => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) await main();
