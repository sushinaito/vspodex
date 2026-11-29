/**
 * R2 rollback carry-over (cutover plan prerequisite S5) against a real local
 * PostgreSQL 17 and real local workerd D1 behind the signed transport handler.
 * Synthetic data only; no provider, network or hosted call.
 *
 * Failure modes recorded before the implementation:
 * - the D1 read writes anything, sends anything but SELECT, or takes more than
 *   one transport request -> fail;
 * - D1 spent more YouTube quota today and PostgreSQL does not learn it -> the
 *   PostgreSQL admission ledger re-admits units Google already charged;
 * - D1 ran today's daily-job slot and PostgreSQL does not learn it -> the job
 *   runs twice (quota-consuming jobs included);
 * - a D1-only pending outbox row is lost, or an announcement D1 already settled
 *   is sent again by PostgreSQL;
 * - an outbox row whose stream PostgreSQL lacks aborts the transaction instead
 *   of being reported;
 * - a PostgreSQL counter is lowered, or a reusable budget row moves to an older
 *   day, or a job slot moves backwards -> fail;
 * - rows outside the current Pacific quota day (yesterday's quota and budget
 *   rows, yesterday's outbox rows, job slots older than 24 hours) move -> fail;
 * - --apply while PostgreSQL is still frozen (default_transaction_read_only)
 *   overrides the freeze -> must refuse and change nothing;
 * - a failure in the middle of --apply leaves part of the carry-over behind ->
 *   must be one transaction;
 * - a second --apply changes anything (even a timestamp) -> must be a no-op;
 * - the connection drops after COMMIT was sent (the server committed, the
 *   acknowledgement is lost) and the tool says nothing was written -> must
 *   report an unknown outcome and how to resolve it;
 * - a table holding more of today's rows than admitted is read and applied
 *   partially -> must refuse before anything is written;
 * - a job or a send that failed with an empty message (last_error '') makes
 *   every capture refuse -> R2 loses the carry-over to a legal value;
 * - an error message longer than any fixed bound (a drizzle query error quotes
 *   every parameter) or holding a NUL, on either side, makes capture or carry
 *   refuse, or the admitted rows' messages together overflow the one 4 MiB D1
 *   read -> R2 loses the carry-over to a diagnostic nothing reads back;
 * - a modified capture, a capture taken near the Pacific turnover, or a capture
 *   from an earlier quota day applied to quota rows -> refused or skipped;
 * - a capture from another D1 (staging D1 is a copy of production and shares
 *   production PostgreSQL) is applied -> must be refused before any write;
 * - connection details from arguments, a capture inside a git worktree, or an
 *   existing capture overwritten -> refused; no secret reaches the output.
 */
import { pg17Bin as pgBin } from '../test-helpers/postgres17.mjs';
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {connect, createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {dependencyOrder} from './copy-manifest.mjs';
import {hashOf} from './copy-run-workdir.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url)), cli = fileURLToPath(new URL('./rollback-carry-over.mjs', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url)));
const postgres = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('postgres');
const tools = createRequire(createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('wrangler/package.json'));

const skip = !pgBin ? 'Local PostgreSQL 17 required; there is no hosted fallback' : false;
const q = s => '"' + s.replaceAll('"', '""') + '"';
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const SECRET = 'c'.repeat(64), PASSWORD = 'pwMARKERcarryOver', NAMESPACE = 'carry-local', ENDPOINT = 'https://carry.invalid/api/internal/d1';

// 20:00 UTC = 13:00 PDT: Pacific quota day 2026-10-03 runs 07:00Z..07:00Z; job slots count from 2026-10-02T20:00Z.
// D1 rows carry microseconds, as the D1 clock and the copy write them; PostgreSQL must keep every digit.
const NOW = new Date('2026-10-03T20:00:00.000Z'), DAY = '2026-10-03', YESTERDAY = '2026-10-02';
const CH = id(1), S = n => id(100 + n), OB = n => id(200 + n);
// Error texts past every bound: finishSlot and the drain store error.message as is.
const LONG_PG = 'Failed query: insert into "stream" ...\nparams: ' + 'x'.repeat(100_001), LONG_D1 = 'carry boom ' + 'y'.repeat(100_001);
const MARK = ' …[truncated by the D1 rollback carry-over]', cut = text => text.slice(0, 500 - MARK.length) + MARK;
const TOUCHED = ['youtube_admission_day', 'youtube_quota_usage', 'youtube_comments_budget', 'watch_youtube_status_budget', 'youtube_live_refresh_budget',
  'clip_rss_fallback_budget', 'reverse_collaborator_budget', 'external_refresh_viewer_budget', 'llm_request_budget', 'worker_job_run', 'notification_outbox'];

let root, port, started = false, pg, url, local, wire, mod;
const transcript = [];
const pgRun = (name, args) => { const r = spawnSync(pgBin + '/' + name, args, {encoding: 'utf8', env: {PATH: process.env.PATH, TMPDIR: tmpdir(), LC_ALL: 'C', LANG: 'C'}, timeout: 60000}); assert.equal(r.status, 0, r.stderr || r.stdout); };

/** The application tables as the catalog declares them, plus the indexes of the tables this tool touches. */
async function createPostgres(sql) {
  await sql.unsafe('CREATE SCHEMA cursor_review;CREATE SCHEMA subtitle_runner_api;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY,email_confirmed_at timestamptz,phone_confirmed_at timestamptz,deleted_at timestamptz,last_sign_in_at timestamptz)');
  await sql.unsafe(readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql', import.meta.url), 'utf8').match(/CREATE OR REPLACE FUNCTION public\.is_blocked_kamito_account_url[\s\S]*?\$function\$;/)[0]);
  for (const e of catalog.enums) await sql.unsafe('CREATE TYPE ' + q(e.schema) + '.' + q(e.name) + ' AS ENUM(' + e.labels.map(x => "'" + x.replaceAll("'", "''") + "'").join(',') + ')');
  for (const key of dependencyOrder(catalog).tables) {
    const table = catalog.tables.find(x => x.schema + '.' + x.name === key), defs = table.columns.map(c => q(c.name) + ' ' + c.type + (c.nullable ? '' : ' NOT NULL') + (c.default ? ' DEFAULT ' + c.default : ''));
    for (const c of table.constraints.filter(c => ['p', 'u', 'c', 'f'].includes(c.kind))) defs.push('CONSTRAINT ' + q(c.name) + ' ' + c.definition);
    await sql.unsafe('CREATE TABLE ' + q(table.schema) + '.' + q(table.name) + '(' + defs.join(',') + ')');
    if (table.schema === 'public' && TOUCHED.includes(table.name)) for (const index of table.indexes ?? []) if (!/_pkey ON /.test(index.definition ?? index)) await sql.unsafe(index.definition ?? index);
  }
  // The real accounting function the PostgreSQL admission path reads (migration 0097), as the oracle below.
  await sql.unsafe(readFileSync(new URL('../../packages/db/migrations/0097_youtube_status_admission.sql', import.meta.url), 'utf8').match(/CREATE OR REPLACE FUNCTION public\.youtube_accounted_units\(p_day date\)[\s\S]*?\$\$;/)[0]);
  // The application role of the freeze (PLAN.md §2.9 sets default_transaction_read_only on it); the tool connects as it.
  await sql.unsafe('CREATE ROLE carry_app LOGIN;GRANT USAGE ON SCHEMA public TO carry_app;GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO carry_app');
}

/** A local D1 behind the real signed handler. Every request is recorded so the tests can prove the read is one SELECT batch. */
async function createD1() {
  const handler = await tools('esbuild').build({stdin: {resolveDir: repo, contents: "import {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export default{fetch(request,env){return handleRemoteD1Request(request,env);}};"}, bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent'});
  const {Miniflare, convertV4MiniflareOptions} = tools('miniflare');
  const miniflare = new Miniflare({...convertV4MiniflareOptions({cf: false, workers: [{name: 'carry-over', modules: true, script: handler.outputFiles[0].text, compatibilityDate: '2026-09-01', d1Databases: {APP_DB: 'carry-over'},
    bindings: {D1_WORKER_ENABLED: '1', D1_WORKER_SECRET: SECRET, D1_WORKER_ORIGIN: 'https://carry.invalid', D1_WORKER_NAMESPACE: NAMESPACE}}]}), telemetry: {enabled: false}});
  const db = await miniflare.getD1Database('APP_DB');
  for (const statement of buildSchema(catalog).statements) await db.prepare(statement.sql).run();
  const log = {requests: 0, statements: [], responseBytes: 0};
  const fetch = async (input, init) => {
    log.requests++;
    for (const statement of JSON.parse(init.body).statements) log.statements.push(statement.sql);
    const response = await miniflare.dispatchFetch(input, {method: init.method, headers: init.headers, body: init.body}), body = await response.text();
    log.responseBytes = Buffer.byteLength(body);
    return new Response(body, {status: response.status, headers: {'content-type': response.headers.get('content-type')}});
  };
  return {miniflare, db, fetch, log};
}

const both = async (pgSql, d1Sql, rows) => {
  for (const row of rows) { await pg.unsafe(pgSql, row); await local.db.prepare(d1Sql).bind(...row).run(); }
};
const pgOnly = async (sql, rows) => { for (const row of rows) await pg.unsafe(sql, row); };
const d1Only = async (sql, rows) => { for (const row of rows) await local.db.prepare(sql).bind(...row).run(); };

/**
 * PostgreSQL = the state frozen at T0 (copied to D1). D1 = that copy after the D1
 * worker and web ran on it (and, for some rows, before: the copy itself).
 */
async function seed() {
  await pg.unsafe("INSERT INTO public.youtube_status_control(id,mode,strict_since) VALUES(true,'fast','2026-09-25')");
  await local.db.prepare("INSERT INTO public__youtube_status_control(id,mode,strict_since) VALUES(1,'fast','2026-09-25')").run();
  await both('INSERT INTO public.channel(id,slug,display_name,primary_platform) VALUES($1,$2,$3,$4)', 'INSERT INTO public__channel(id,slug,display_name,primary_platform) VALUES(?,?,?,?)', [[CH, 'carry-ch', 'Carry', 'youtube']]);
  const streams = n => [S(n), CH, 'youtube', 'carryvid' + String(n).padStart(3, '0'), 'Carry ' + n, 'live'];
  await both('INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,status) VALUES($1,$2,$3,$4,$5,$6)', 'INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) VALUES(?,?,?,?,?,?)', [1, 2, 3, 5, 6, 7, 8].map(streams));
  await d1Only('INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) VALUES(?,?,?,?,?,?)', [streams(4)]); // first seen during the D1 era

  const admission = ['INSERT INTO public.youtube_admission_day(usage_date,ordinary,comments,status,search,last_key_suffix,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    'INSERT INTO public__youtube_admission_day(usage_date,ordinary,comments,status,search,last_key_suffix,updated_at) VALUES(?,?,?,?,?,?,?)'];
  await pgOnly(admission[0], [[DAY, 1000, 10, 200, 5, 'keyAAA', '2026-10-03T17:00:00.000000Z'], [YESTERDAY, 50000, 100, 6000, 50, 'keyAAA', '2026-10-03T06:59:00.000000Z']]);
  await d1Only(admission[1], [[DAY, 4000, 30, 900, 3, 'keyBBB', '2026-10-03T19:59:00.123456Z'], [YESTERDAY, 50500, 120, 6010, 60, 'keyBBB', '2026-10-03T06:59:30.000000Z']]);
  await pgOnly('INSERT INTO public.youtube_quota_usage VALUES($1,$2,$3,$4,$5)', [[DAY, 'aaaaaa', 100, 10, '2026-10-03T17:00:00.000000Z'], [YESTERDAY, 'aaaaaa', 900, 90, '2026-10-03T06:00:00.000000Z']]);
  await d1Only('INSERT INTO public__youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count,updated_at) VALUES(?,?,?,?,?)', [[DAY, 'aaaaaa', 400, 40, '2026-10-03T19:58:00.000000Z'], [DAY, 'bbbbbb', 50, 5, '2026-10-03T19:00:00.000000Z'], [YESTERDAY, 'aaaaaa', 950, 95, '2026-10-03T06:58:00.000000Z']]);

  // Reusable rows: a later Pacific day replaces, the same day takes the larger counter, never a smaller one.
  await pg.unsafe(`INSERT INTO public.youtube_comments_budget VALUES(true,'${YESTERDAY}',200);INSERT INTO public.watch_youtube_status_budget VALUES(true,'${DAY}',100,'2026-10-03T17:00:00.000000Z');
    INSERT INTO public.youtube_live_refresh_budget VALUES(true,'${DAY}',900,'2026-10-03T17:00:00.000000Z');INSERT INTO public.reverse_collaborator_budget VALUES(true,'${DAY}',1,2,3);
    INSERT INTO public.external_refresh_viewer_budget VALUES('youtube','${DAY}',5),('twitch','${DAY}',3);
    INSERT INTO public.llm_request_budget VALUES('gemini-x','${DAY}',100,'2026-10-03T17:00:00.000000Z'),('old-model','${YESTERDAY}',9,'2026-10-02T20:00:00.000000Z')`);
  await local.db.batch([
    local.db.prepare(`INSERT INTO public__youtube_comments_budget VALUES(1,'${DAY}',12)`),
    local.db.prepare(`INSERT INTO public__watch_youtube_status_budget VALUES(1,'${DAY}',300,'2026-10-03T19:50:00.000007Z')`),
    local.db.prepare(`INSERT INTO public__youtube_live_refresh_budget VALUES(1,'${DAY}',800,'2026-10-03T19:50:00.000000Z')`),
    local.db.prepare(`INSERT INTO public__clip_rss_fallback_budget VALUES(1,'${DAY}',40,10,'2026-10-03T19:40:00.000000Z')`),
    local.db.prepare(`INSERT INTO public__reverse_collaborator_budget VALUES(1,'${YESTERDAY}',5,5,5)`),
    local.db.prepare(`INSERT INTO public__external_refresh_viewer_budget VALUES('youtube','${DAY}',20),('twitch','${DAY}',9)`),
    local.db.prepare(`INSERT INTO public__llm_request_budget VALUES('gemini-x','${DAY}',300,'2026-10-03T19:55:00.000000Z'),('gemma-y','${DAY}',7,'2026-10-03T19:00:00.000000Z'),('old-model','${YESTERDAY}',50,'2026-10-03T06:00:00.000000Z')`),
  ]);

  const job = ['INSERT INTO public.worker_job_run(job_name,slot_at,last_started_at,last_finished_at,last_status,last_error,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    'INSERT INTO public__worker_job_run(job_name,slot_at,last_started_at,last_finished_at,last_status,last_error,updated_at) VALUES(?,?,?,?,?,?,?)'];
  await pgOnly(job[0], [
    // Its last PostgreSQL-era run failed on a bulk statement; D1 then ran the next slot.
    ['job-today', '2026-10-02T08:30:00.000000Z', '2026-10-02T08:30:05.000000Z', '2026-10-02T08:40:00.000000Z', 'failed', LONG_PG, '2026-10-02T08:40:00.000000Z'],
    ['job-old', '2026-10-01T14:00:00.000000Z', '2026-10-01T14:00:05.000000Z', '2026-10-01T14:10:00.000000Z', 'ok', null, '2026-10-01T14:10:00.000000Z'],
    ['job-same', '2026-10-03T10:20:00.000000Z', '2026-10-03T10:20:05.000000Z', null, 'running', null, '2026-10-03T10:20:05.000000Z'],
    // A job that threw `new Error()` stores '' (finishSlot keeps error.message), on either side.
    ['job-pg-newer', '2026-10-03T15:00:00.000000Z', '2026-10-03T15:00:05.000000Z', '2026-10-03T15:05:00.000000Z', 'failed', '', '2026-10-03T15:05:00.000000Z'],
    ['job-failed', '2026-10-02T09:10:00.000000Z', '2026-10-02T09:10:05.000000Z', '2026-10-02T09:12:00.000000Z', 'ok', null, '2026-10-02T09:12:00.000000Z'],
    ['job-running', '2026-10-02T19:30:00.000000Z', '2026-10-02T19:30:05.000000Z', '2026-10-02T19:40:00.000000Z', 'ok', null, '2026-10-02T19:40:00.000000Z'],
  ]);
  await d1Only(job[1], [
    ['job-today', '2026-10-03T08:30:00.000000Z', '2026-10-03T08:30:04.654321Z', '2026-10-03T08:45:00.000000Z', 'ok', null, '2026-10-03T08:45:00.000000Z'],
    ['job-d1-only', '2026-10-03T11:00:00.000000Z', '2026-10-03T11:00:03.000000Z', '2026-10-03T11:20:00.000000Z', 'ok', null, '2026-10-03T11:20:00.000000Z'],
    ['job-old', '2026-10-02T14:00:00.000000Z', '2026-10-02T14:00:05.000000Z', '2026-10-02T14:10:00.000000Z', 'ok', null, '2026-10-02T14:10:00.000000Z'],
    ['job-same', '2026-10-03T10:20:00.000000Z', '2026-10-03T10:20:05.000000Z', '2026-10-03T10:40:00.000000Z', 'ok', null, '2026-10-03T10:40:00.000000Z'],
    ['job-pg-newer', '2026-10-02T21:00:00.000000Z', '2026-10-02T21:00:05.000000Z', '2026-10-02T21:05:00.000000Z', 'failed', '', '2026-10-02T21:05:00.000000Z'],
    ['job-failed', '2026-10-03T09:10:00.000000Z', '2026-10-03T09:10:05.000000Z', '2026-10-03T09:12:00.000000Z', 'failed', LONG_D1, '2026-10-03T09:12:00.000000Z'],
    ['job-running', '2026-10-03T19:30:00.000000Z', '2026-10-03T19:30:05.000001Z', null, 'running', null, '2026-10-03T19:30:05.000001Z'],
  ]);

  const outbox = ['INSERT INTO public.notification_outbox(id,stream_id,kind,created_at,settled_at,outcome,attempts,last_error) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
    'INSERT INTO public__notification_outbox(id,stream_id,kind,created_at,settled_at,outcome,attempts,last_error) VALUES(?,?,?,?,?,?,?,?)'];
  await pgOnly(outbox[0], [
    [OB(3), S(3), 'live', '2026-10-03T17:30:00.000000Z', null, null, 1, LONG_PG], // pending at T0, one failed attempt
    [OB(6), S(6), 'live', '2026-10-03T16:00:00.000000Z', '2026-10-03T16:00:01.000000Z', 'sent', 1, null],
    [OB(7), S(7), 'scheduled', '2026-10-03T15:00:00.000000Z', '2026-10-03T15:00:02.000000Z', 'sent', 1, null],
    [OB(9), S(8), 'live', '2026-10-03T19:40:00.000000Z', null, null, 0, null], // enqueued by the PostgreSQL web after the unfreeze
  ]);
  await d1Only(outbox[1], [
    [OB(1), S(1), 'live', '2026-10-03T19:30:00.999999Z', null, null, 1, 'retry\0' + 'z'.repeat(100_001)], // a failed attempt, to be retried
    [OB(2), S(2), 'scheduled', '2026-10-03T18:30:00.000000Z', '2026-10-03T18:30:01.000000Z', 'failed', 1, ''], // a send that failed with an empty message
    [OB(3), S(3), 'live', '2026-10-03T17:30:00.000000Z', '2026-10-03T18:05:00.123456Z', 'sent', 1, null],
    [OB(4), S(4), 'live', '2026-10-03T19:00:00.000000Z', null, null, 0, null],
    [OB(5), S(5), 'live', '2026-10-02T20:00:00.000000Z', null, null, 0, null], // Pacific 2026-10-02
    [OB(6), S(6), 'live', '2026-10-03T16:00:00.000000Z', '2026-10-03T16:00:01.000000Z', 'sent', 1, null],
    [OB(7), S(7), 'scheduled', '2026-10-03T15:00:00.000000Z', '2026-10-03T15:00:02.000000Z', 'sent', 1, null],
    [OB(10), S(8), 'live', '2026-10-03T19:20:00.000000Z', '2026-10-03T19:20:01.000000Z', 'sent', 1, null],
  ]);
}

/** Every row of every table the tool may touch, with timestamps in one canonical form. */
async function snapshot() {
  const out = {};
  for (const table of TOUCHED) {
    const columns = catalog.tables.find(t => t.schema === 'public' && t.name === table).columns;
    const projection = columns.map(c => /timestamp/.test(c.type) ? `to_char(${q(c.name)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${q(c.name)}` : `${q(c.name)}::text AS ${q(c.name)}`).join(',');
    out[table] = (await pg.unsafe(`SELECT ${projection} FROM public.${q(table)} ORDER BY 1,2`)).map(row => ({...row}));
  }
  return out;
}
async function d1Snapshot() {
  const out = {};
  for (const table of TOUCHED) out[table] = (await local.db.prepare(`SELECT * FROM public__${table} ORDER BY 1,2`).all()).results;
  return out;
}

const env = (extra = {}) => ({D1_COPY_TARGET_URL: ENDPOINT, D1_COPY_TARGET_NAMESPACE: NAMESPACE, D1_COPY_TARGET_SECRET: SECRET, D1_ROLLBACK_POSTGRES_URL: url, ...extra});
const call = async (args, {now = NOW, environment = env(), inject = {}} = {}) => {
  const r = await mod.run(args, {env: environment, inject: {fetch: local.fetch, now, ...inject}});
  transcript.push(JSON.stringify(r.output));
  return r;
};
const capturePath = name => join(root, 'private', name);
const accounted = async () => Number((await pg.unsafe(`SELECT public.youtube_accounted_units('${DAY}')::int AS n`))[0].n);

// The worker's own PostgreSQL slot claim (apps/worker/src/lib/durable-schedule.ts), not a second copy of its predicate.
const claimSource = readFileSync(new URL('../../apps/worker/src/lib/durable-schedule.ts', import.meta.url), 'utf8').match(/async function claimSlot[\s\S]*?sql`([\s\S]*?)`\);/)[1];
const CLAIM_SQL = ['${job.name}', '${slot.toISOString()}::timestamptz', '${Math.round(retryAfterMs / 1000)}'].reduce((text, part, i) => {
  assert.equal(text.split(part).length, 2, 'claimSlot interpolation changed: ' + part);
  return text.replace(part, () => '$' + (i + 1) + (part.endsWith('::timestamptz') ? '::timestamptz' : ''));
}, claimSource);
const wouldClaim = async (name, slot) => pg.begin(async tx => { const rows = await tx.unsafe(CLAIM_SQL, [name, slot, 5400]); throw Object.assign(new Error('rollback'), {rows}); }).catch(error => { if (!error.rows) throw error; return error.rows.length > 0; });

/**
 * A loopback proxy to the test PostgreSQL that forwards the client's COMMIT, lets the server commit,
 * and then drops the connection instead of relaying the acknowledgement (a pooler restart or a
 * network cut at that moment): the transaction is committed and the client sees only an error.
 */
async function commitAckDropper() {
  const state = {dropped: false}, sockets = new Set();
  const server = createServer(client => {
    const upstream = connect(port, '127.0.0.1');
    for (const socket of [client, upstream]) { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => { client.destroy(); upstream.destroy(); }); }
    let frames = Buffer.alloc(0), untyped = true, armed = false, reply = Buffer.alloc(0);
    client.on('data', chunk => {
      // Frontend messages; the startup message (and an SSL or GSS request before it) has no type byte.
      frames = Buffer.concat([frames, chunk]);
      for (let head = untyped ? 0 : 1; frames.length >= head + 4 && frames.length >= frames.readInt32BE(head) + head; head = untyped ? 0 : 1) {
        const message = frames.subarray(0, frames.readInt32BE(head) + head);
        frames = frames.subarray(message.length);
        if (untyped) { untyped = [80877103, 80877104].includes(message.readInt32BE(4)); continue; }
        const type = String.fromCharCode(message[0]), parts = message.subarray(5).toString('utf8').split('\0');
        if ((type === 'Q' ? parts[0] : type === 'P' ? parts[1] : '').trim().toLowerCase() === 'commit') armed = true;
      }
      upstream.write(chunk);
    });
    upstream.on('data', chunk => {
      if (!armed) return void client.write(chunk);
      reply = Buffer.concat([reply, chunk]);
      if (reply.includes('COMMIT\0')) { state.dropped = true; client.destroy(); upstream.destroy(); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {state, url: `postgres://carry_app:${PASSWORD}@127.0.0.1:${server.address().port}/postgres`,
    close: () => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); }};
}

before(async () => {
  if (skip) return;
  mod = await import('./rollback-carry-over.mjs');
  root = mkdtempSync((existsSync('/private/tmp') ? '/private/tmp' : tmpdir()) + '/carry-over-');
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  pgRun('initdb', ['-D', root + '/pg', '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  pgRun('pg_ctl', ['-D', root + '/pg', '-l', root + '/postgres.log', '-o', `-h 127.0.0.1 -p ${port} -k ${root}`, '-w', 'start']);
  started = true;
  pg = postgres({host: '127.0.0.1', port, database: 'postgres', username: 'postgres', max: 1, prepare: false, onnotice: () => {}});
  url = `postgres://carry_app:${PASSWORD}@127.0.0.1:${port}/postgres`;
  await createPostgres(pg);
  local = await createD1();
  await seed();
  mkdirSync(join(root, 'private'), {mode: 0o700});
});
after(async () => {
  await pg?.end({timeout: 2});
  await local?.miniflare.dispose();
  if (started) pgRun('pg_ctl', ['-D', root + '/pg', '-m', 'immediate', '-w', 'stop']);
  if (root) rmSync(root, {recursive: true, force: true});
  // No secret and no connection detail ever reaches the tool's output.
  const printed = transcript.join('\n');
  assert.ok(!printed.includes(SECRET) && !printed.includes(PASSWORD) && !printed.includes('aaaaaa') && !printed.includes('bbbbbb') && !printed.includes('carry boom'));
});

test('connection details come from the environment only; the capture is private and never overwritten', {skip}, async () => {
  assert.equal((await call(['carry', '--postgres-url', url])).exitCode, 2);
  assert.match((await call(['carry', '--postgres-url', url])).output.reason, /environment/);
  assert.equal((await call(['capture'])).exitCode, 2);
  assert.equal((await call(['capture', '--out', 'relative.json'])).exitCode, 2);
  assert.equal((await call(['unknown'])).exitCode, 2);
  const inside = join(repo, 'output', 'carry-capture-inside-repo.json');
  assert.match((await call(['capture', '--out', inside])).output.reason, /outside every git worktree/);
  assert.equal(existsSync(inside), false);
  const missing = await call(['capture', '--out', capturePath('never.json')], {environment: {}});
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.output.variable, 'D1_COPY_TARGET_URL');
  assert.equal(existsSync(capturePath('never.json')), false);
  const noPostgres = await call(['carry'], {environment: env({D1_ROLLBACK_POSTGRES_URL: ''})});
  assert.equal(noPostgres.output.variable, 'D1_ROLLBACK_POSTGRES_URL');
  const plain = await call(['carry'], {environment: env({D1_ROLLBACK_POSTGRES_URL: `postgres://carry_app:${PASSWORD}@db.example.invalid:5432/postgres`})});
  assert.match(plain.output.reason, /TLS/);
  // The process entry point prints one JSON object and exits with the same codes.
  const usage = spawnSync(process.execPath, [cli, 'carry', '--secret', SECRET], {encoding: 'utf8', env: {PATH: process.env.PATH}});
  assert.equal(usage.status, 2);
  assert.equal(JSON.parse(usage.stderr).command, 'carry');
  const refused = spawnSync(process.execPath, [cli, 'carry'], {encoding: 'utf8', env: {PATH: process.env.PATH}});
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).variable, 'D1_ROLLBACK_POSTGRES_URL');
  transcript.push(usage.stdout, usage.stderr, refused.stdout, refused.stderr);
});

test('capture reads today through the signed transport in one SELECT-only request and writes nothing to D1', {skip}, async t => {
  // A wrong --out directory is refused before the hosted read is spent.
  const noDir = join(root, 'private', 'missing-dir'), unspent = local.log.requests;
  const wrong = await call(['capture', '--out', join(noDir, 'x.json')]);
  assert.equal(wrong.exitCode, 1);
  assert.match(wrong.output.reason, /directory .* does not exist/);
  assert.equal(local.log.requests, unspent, 'a wrong --out directory cost a D1 request');
  assert.equal(existsSync(noDir), false);

  const before = await d1Snapshot(), requests = local.log.requests, statements = local.log.statements.length;
  const r = await call(['capture', '--out', capturePath('capture.json')]);
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(local.log.requests - requests, 1);
  const sent = local.log.statements.slice(statements);
  assert.ok(sent.length > 0 && sent.every(sql => /^\s*SELECT\b/i.test(sql)), JSON.stringify(sent));
  assert.deepEqual(await d1Snapshot(), before);
  assert.equal(statSync(capturePath('capture.json')).mode & 0o777, 0o600);
  assert.equal(r.output.status, 'captured');
  assert.equal(r.output.quotaDay, DAY);
  assert.deepEqual(r.output.rows, {
    'public.youtube_admission_day': 1, 'public.youtube_quota_usage': 2, 'public.youtube_comments_budget': 1, 'public.watch_youtube_status_budget': 1,
    'public.youtube_live_refresh_budget': 1, 'public.clip_rss_fallback_budget': 1, 'public.reverse_collaborator_budget': 0, 'public.external_refresh_viewer_budget': 1,
    'public.llm_request_budget': 2, 'public.worker_job_run': 6, 'public.notification_outbox': 7,
  });
  assert.equal(r.output.window.quotaDayStart, '2026-10-03T07:00:00.000000Z');
  assert.equal(r.output.window.quotaDayEnd, '2026-10-04T07:00:00.000000Z');
  assert.equal(r.output.window.jobSlotsAfter, '2026-10-02T20:00:00.000000Z');
  assert.match(r.output.sha256, /^[a-f0-9]{64}$/);
  // Error texts are diagnostics: cut in the D1 read itself, never a reason to refuse.
  assert.ok(local.log.responseBytes < 100_000, `the D1 read returned ${local.log.responseBytes} bytes`);
  const saved = JSON.parse(readFileSync(capturePath('capture.json'), 'utf8')).rows;
  assert.equal(saved['public.worker_job_run'].find(row => row.job_name === 'job-failed').last_error, cut(LONG_D1));
  const retry = saved['public.notification_outbox'].find(row => row.id === OB(1)).last_error;
  assert.ok(retry.startsWith('retry') && !retry.includes('\0') && retry.length <= 500, JSON.stringify(retry.slice(0, 40)));
  t.diagnostic(JSON.stringify({file: undefined, ...r.output, responseBytes: local.log.responseBytes}));
  // Never replaced.
  const again = await call(['capture', '--out', capturePath('capture.json')]);
  assert.equal(again.exitCode, 1);
  assert.match(again.output.reason, /already exists/);
});

test('dry run prints the per-table diff and changes nothing, even while PostgreSQL is frozen', {skip}, async ctx => {
  await pg.unsafe('ALTER ROLE carry_app SET default_transaction_read_only = on');
  try {
    const before = await snapshot();
    const r = await call(['carry', '--capture', capturePath('capture.json')]);
    assert.equal(r.exitCode, 0, JSON.stringify(r.output));
    ctx.diagnostic(JSON.stringify(r.output));
    assert.equal(r.output.status, 'planned');
    assert.equal(r.output.apply, false);
    assert.equal(r.output.postgres.readOnly, true);
    const t = r.output.tables;
    const counts = name => (({insert = 0, update = 0, settle = 0, unchanged = 0, missingStream = 0}) => ({insert, update, settle, unchanged, missingStream}))(t[name]);
    assert.deepEqual(counts('public.youtube_admission_day'), {insert: 0, update: 1, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.youtube_quota_usage'), {insert: 1, update: 1, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.youtube_comments_budget'), {insert: 0, update: 1, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.watch_youtube_status_budget'), {insert: 0, update: 1, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.youtube_live_refresh_budget'), {insert: 0, update: 0, settle: 0, unchanged: 1, missingStream: 0});
    assert.deepEqual(counts('public.clip_rss_fallback_budget'), {insert: 1, update: 0, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.reverse_collaborator_budget'), {insert: 0, update: 0, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.external_refresh_viewer_budget'), {insert: 0, update: 1, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.llm_request_budget'), {insert: 1, update: 1, settle: 0, unchanged: 0, missingStream: 0});
    assert.deepEqual(counts('public.worker_job_run'), {insert: 1, update: 4, settle: 0, unchanged: 1, missingStream: 0});
    assert.deepEqual(counts('public.notification_outbox'), {insert: 2, update: 0, settle: 2, unchanged: 2, missingStream: 1});
    assert.deepEqual(r.output.totals, {insert: 6, update: 10, settle: 2, writes: 18});
    // The number the rollback is about: what PostgreSQL's admission accounting (youtube_accounted_units) reads today.
    assert.deepEqual(r.output.quota, {d1AccountedUnits: 4900, postgresAccountedUnits: {before: 1200}});
    const admission = t['public.youtube_admission_day'].changes[0];
    assert.deepEqual(admission.key, {usage_date: DAY});
    assert.deepEqual(admission.before, {usage_date: DAY, ordinary: 1000, comments: 10, status: 200, search: 5});
    assert.deepEqual(admission.after, {usage_date: DAY, ordinary: 4000, comments: 30, status: 900, search: 5});
    assert.deepEqual(t['public.youtube_comments_budget'].changes[0].after, {usage_date: DAY, units_reserved: 12});
    assert.deepEqual(t['public.notification_outbox'].missingStreamRows, [{id: OB(4), stream_id: S(4), kind: 'live'}]);
    assert.deepEqual(t['public.notification_outbox'].changes.map(c => [c.action, c.key.id]).sort(), [['insert', OB(1)], ['insert', OB(2)], ['settle', OB(3)], ['settle', OB(9)]]);
    assert.deepEqual(t['public.worker_job_run'].changes.map(c => [c.action, c.key.job_name, c.after.slot_at, c.after.last_status]).sort(), [
      ['insert', 'job-d1-only', '2026-10-03T11:00:00.000000Z', 'ok'], ['update', 'job-failed', '2026-10-03T09:10:00.000000Z', 'failed'],
      ['update', 'job-running', '2026-10-03T19:30:00.000000Z', 'running'], ['update', 'job-same', '2026-10-03T10:20:00.000000Z', 'ok'],
      ['update', 'job-today', '2026-10-03T08:30:00.000000Z', 'ok']]);
    assert.ok(r.output.bounds.rowCaps['public.notification_outbox'] >= 1000);
    assert.deepEqual(await snapshot(), before);
    // A live read through the open transport plans exactly the same carry-over.
    const live = await call(['carry']);
    assert.equal(live.exitCode, 0, JSON.stringify(live.output));
    assert.deepEqual(live.output.tables, r.output.tables);
    assert.deepEqual(await snapshot(), before);
    // The operator sees which D1 the plan came from.
    assert.equal(r.output.capture.namespace, NAMESPACE);
    assert.equal(live.output.capture.namespace, NAMESPACE);
  } finally {
    await pg.unsafe('ALTER ROLE carry_app RESET default_transaction_read_only');
  }
});

test('--apply refuses while PostgreSQL is still read-only and changes nothing', {skip}, async () => {
  await pg.unsafe('ALTER ROLE carry_app SET default_transaction_read_only = on');
  try {
    const before = await snapshot();
    const r = await call(['carry', '--capture', capturePath('capture.json'), '--apply']);
    assert.equal(r.exitCode, 1);
    assert.equal(r.output.status, 'refused');
    assert.match(r.output.reason, /read-only/);
    assert.match(r.output.reason, /unfreeze/);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await pg.unsafe('ALTER ROLE carry_app RESET default_transaction_read_only');
  }
});

test('a capture from another D1 namespace is refused before anything is written', {skip}, async () => {
  const body = JSON.parse(readFileSync(capturePath('capture.json'), 'utf8'));
  delete body.sha256;
  body.source.namespace = 'carry-staging';
  writeFileSync(capturePath('other-namespace.json'), JSON.stringify({...body, sha256: hashOf(body)}), {mode: 0o600});
  const before = await snapshot();
  const dry = await call(['carry', '--capture', capturePath('other-namespace.json')]);
  assert.equal(dry.exitCode, 1, JSON.stringify(dry.output));
  assert.equal(dry.output.status, 'refused');
  assert.match(dry.output.reason, /namespace/);
  assert.deepEqual([dry.output.captureNamespace, dry.output.expectedNamespace], ['carry-staging', NAMESPACE]);
  const apply = await call(['carry', '--capture', capturePath('other-namespace.json'), '--apply']);
  assert.equal(apply.exitCode, 1);
  assert.match(apply.output.reason, /namespace/);
  assert.deepEqual(await snapshot(), before);
  // Without an expectation (no D1_COPY_TARGET_NAMESPACE, no --expect-namespace) a capture is not applied either.
  const unset = await call(['carry', '--capture', capturePath('capture.json'), '--apply'], {environment: env({D1_COPY_TARGET_NAMESPACE: ''})});
  assert.equal(unset.exitCode, 1);
  assert.match(unset.output.reason, /--expect-namespace/);
  assert.deepEqual(await snapshot(), before);
  // An explicit expectation names the D1 the operator means; a live read must come from it too.
  const named = await call(['carry', '--capture', capturePath('other-namespace.json'), '--expect-namespace', 'carry-staging']);
  assert.equal(named.exitCode, 0, JSON.stringify(named.output));
  assert.equal(named.output.capture.namespace, 'carry-staging');
  const live = await call(['carry', '--expect-namespace', 'carry-staging']);
  assert.equal(live.exitCode, 1);
  assert.match(live.output.reason, /namespace/);
  assert.deepEqual(await snapshot(), before);
});

test('a failure in the middle of --apply leaves nothing behind: one transaction', {skip}, async () => {
  const before = await snapshot();
  await pg.unsafe(`CREATE FUNCTION carry_fail() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.id='${OB(2)}' THEN RAISE EXCEPTION 'injected carry failure'; END IF; RETURN NEW; END$$;
    CREATE TRIGGER carry_fail BEFORE INSERT ON public.notification_outbox FOR EACH ROW EXECUTE FUNCTION carry_fail()`);
  try {
    const r = await call(['carry', '--capture', capturePath('capture.json'), '--apply']);
    assert.equal(r.exitCode, 1);
    assert.equal(r.output.status, 'failed');
    // The injected trigger (RAISE EXCEPTION) stopped it, after the earlier tables' writes had been sent.
    assert.equal(r.output.sqlstate, 'P0001');
    assert.match(r.output.reason, /rolled back/);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await pg.unsafe('DROP TRIGGER carry_fail ON public.notification_outbox;DROP FUNCTION carry_fail()');
  }
});

test('--apply carries today into PostgreSQL in one transaction; the PostgreSQL code then sees it; a second apply is a no-op', {skip}, async () => {
  const before = await snapshot();
  assert.equal(await accounted(), 1200);
  assert.equal(await wouldClaim('job-today', '2026-10-03T08:30:00.000Z'), true);
  assert.equal(await wouldClaim('job-d1-only', '2026-10-03T11:00:00.000Z'), true);

  const r = await call(['carry', '--capture', capturePath('capture.json'), '--apply']);
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.status, 'applied');
  assert.deepEqual(r.output.totals, {insert: 6, update: 10, settle: 2, writes: 18});
  assert.deepEqual(r.output.quota, {d1AccountedUnits: 4900, postgresAccountedUnits: {before: 1200, after: 4900}});
  const afterApply = await snapshot();

  // Exactly the expected rows changed; everything else, yesterday included, is untouched.
  const byKey = (table, key) => Object.fromEntries(afterApply[table].map(row => [key(row), row]));
  const was = (table, key) => Object.fromEntries(before[table].map(row => [key(row), row]));
  const admission = byKey('youtube_admission_day', r => r.usage_date);
  assert.deepEqual([admission[DAY].ordinary, admission[DAY].comments, admission[DAY].status, admission[DAY].search, admission[DAY].last_key_suffix, admission[DAY].updated_at],
    ['4000', '30', '900', '5', 'keyBBB', '2026-10-03T19:59:00.123456Z']);
  assert.deepEqual(admission[YESTERDAY], was('youtube_admission_day', r => r.usage_date)[YESTERDAY]);
  const usage = byKey('youtube_quota_usage', r => r.usage_date + '/' + r.api_key_suffix);
  assert.deepEqual([usage[DAY + '/aaaaaa'].units_used, usage[DAY + '/aaaaaa'].calls_count, usage[DAY + '/bbbbbb'].units_used, usage[DAY + '/bbbbbb'].calls_count], ['400', '40', '50', '5']);
  assert.deepEqual(usage[YESTERDAY + '/aaaaaa'], was('youtube_quota_usage', r => r.usage_date + '/' + r.api_key_suffix)[YESTERDAY + '/aaaaaa']);
  assert.deepEqual(afterApply.youtube_comments_budget.map(r => [r.usage_date, r.units_reserved]), [[DAY, '12']]);
  assert.deepEqual(afterApply.watch_youtube_status_budget.map(r => [r.usage_date, r.units_reserved, r.updated_at]), [[DAY, '300', '2026-10-03T19:50:00.000007Z']]);
  assert.deepEqual(afterApply.youtube_live_refresh_budget, before.youtube_live_refresh_budget);
  assert.deepEqual(afterApply.clip_rss_fallback_budget.map(r => [r.usage_date, r.units_reserved, r.sweep_units_reserved]), [[DAY, '40', '10']]);
  assert.deepEqual(afterApply.reverse_collaborator_budget, before.reverse_collaborator_budget);
  assert.deepEqual(afterApply.external_refresh_viewer_budget.map(r => [r.platform, r.usage_date, r.units_reserved]), [['twitch', DAY, '3'], ['youtube', DAY, '20']]);
  assert.deepEqual(afterApply.llm_request_budget.map(r => [r.model, r.usage_date, r.requests_reserved]), [['gemini-x', DAY, '300'], ['gemma-y', DAY, '7'], ['old-model', YESTERDAY, '9']]);
  const jobs = byKey('worker_job_run', r => r.job_name);
  assert.deepEqual(Object.values(jobs).map(j => [j.job_name, j.slot_at, j.last_status, j.last_error]), [
    ['job-d1-only', '2026-10-03T11:00:00.000000Z', 'ok', null], ['job-failed', '2026-10-03T09:10:00.000000Z', 'failed', cut(LONG_D1)],
    ['job-old', '2026-10-01T14:00:00.000000Z', 'ok', null], ['job-pg-newer', '2026-10-03T15:00:00.000000Z', 'failed', ''],
    ['job-running', '2026-10-03T19:30:00.000000Z', 'running', null], ['job-same', '2026-10-03T10:20:00.000000Z', 'ok', null],
    ['job-today', '2026-10-03T08:30:00.000000Z', 'ok', null]]);
  assert.equal(jobs['job-same'].last_finished_at, '2026-10-03T10:40:00.000000Z');
  assert.equal(jobs['job-running'].last_started_at, '2026-10-03T19:30:05.000001Z');
  assert.equal(jobs['job-today'].last_started_at, '2026-10-03T08:30:04.654321Z');
  const outbox = byKey('notification_outbox', r => r.id);
  assert.deepEqual(Object.keys(outbox).sort(), [OB(1), OB(2), OB(3), OB(6), OB(7), OB(9)]);
  assert.deepEqual([outbox[OB(1)].settled_at, outbox[OB(1)].outcome, outbox[OB(1)].created_at, outbox[OB(1)].attempts], [null, null, '2026-10-03T19:30:00.999999Z', '1']);
  assert.ok(outbox[OB(1)].last_error.startsWith('retry') && outbox[OB(1)].last_error.length <= 500);
  assert.deepEqual([outbox[OB(2)].outcome, outbox[OB(2)].last_error, outbox[OB(3)].outcome, outbox[OB(3)].settled_at, outbox[OB(3)].last_error, outbox[OB(9)].outcome],
    ['failed', '', 'sent', '2026-10-03T18:05:00.123456Z', null, 'sent']);
  assert.deepEqual(outbox[OB(6)], was('notification_outbox', r => r.id)[OB(6)]);

  // The PostgreSQL admission path now counts D1's spend; the PostgreSQL scheduler will not run D1's slots again.
  assert.equal(await accounted(), 4900);
  assert.equal(await wouldClaim('job-today', '2026-10-03T08:30:00.000Z'), false);
  assert.equal(await wouldClaim('job-d1-only', '2026-10-03T11:00:00.000Z'), false);

  // Idempotent: the second apply finds nothing to do and writes nothing, not even a timestamp.
  const second = await call(['carry', '--capture', capturePath('capture.json'), '--apply']);
  assert.equal(second.exitCode, 0, JSON.stringify(second.output));
  assert.equal(second.output.status, 'nothing-to-do');
  assert.deepEqual(second.output.totals, {insert: 0, update: 0, settle: 0, writes: 0});
  assert.deepEqual(await snapshot(), afterApply);
});

test('a connection lost after COMMIT reports an unknown outcome, and the dry run then tells which', {skip}, async () => {
  // Take part of the carry-over back by hand so the apply below has something to commit.
  await pg.unsafe(`DELETE FROM public.notification_outbox WHERE id = '${OB(1)}'`);
  await pg.unsafe(`UPDATE public.youtube_admission_day SET ordinary = 1000 WHERE usage_date = '${DAY}'`);
  assert.equal(await accounted(), 1900);
  const proxy = await commitAckDropper();
  let lost;
  try {
    lost = await call(['carry', '--capture', capturePath('capture.json'), '--apply'], {environment: env({D1_ROLLBACK_POSTGRES_URL: proxy.url})});
  } finally {
    await proxy.close();
  }
  assert.equal(proxy.state.dropped, true, 'the proxy never saw the COMMIT acknowledged');
  assert.equal(lost.exitCode, 1);
  assert.equal(lost.output.status, 'unknown', JSON.stringify(lost.output));
  assert.match(lost.output.reason, /COMMIT/);
  assert.match(lost.output.reason, /nothing-to-do/);
  assert.doesNotMatch(lost.output.reason, /rolled back|nothing was written/);
  assert.equal(typeof lost.output.code, 'string');
  // PostgreSQL did commit; the dry run the reason points to says so.
  assert.equal((await pg.unsafe(`SELECT count(*)::int AS n FROM public.notification_outbox WHERE id = '${OB(1)}'`))[0].n, 1);
  assert.equal(await accounted(), 4900);
  const check = await call(['carry', '--capture', capturePath('capture.json')]);
  assert.equal(check.exitCode, 0, JSON.stringify(check.output));
  assert.equal(check.output.status, 'nothing-to-do');
});

test('a table holding more of today\'s rows than admitted is refused before anything is written', {skip}, async t => {
  const extra = Array.from({length: 65}, (_, i) => [DAY, 'z' + String(i).padStart(5, '0'), 1, 1, '2026-10-03T19:00:00.000000Z']);
  await d1Only('INSERT INTO public__youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count,updated_at) VALUES(?,?,?,?,?)', extra);
  t.after(() => local.db.prepare("DELETE FROM public__youtube_quota_usage WHERE api_key_suffix LIKE 'z%'").run());
  const r = await call(['capture', '--out', capturePath('oversize.json')]);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.status, 'refused');
  assert.equal(r.output.table, 'public.youtube_quota_usage');
  assert.equal(r.output.cap, 64);
  assert.equal(existsSync(capturePath('oversize.json')), false);
  const before = await snapshot();
  const live = await call(['carry', '--apply']);
  assert.equal(live.exitCode, 1);
  assert.equal(live.output.table, 'public.youtube_quota_usage');
  assert.deepEqual(await snapshot(), before);
});

test('every admitted row carrying an oversized error text still fits the one D1 read, and carry plans it', {skip}, async t => {
  // A Pacific day of its own (2026-10-06), so the rows above stay out of it. U+0001 is the widest
  // character in the JSON response (6 bytes), and 2,000 of them per row overflow 4 MiB uncut.
  const at = new Date('2026-10-06T20:00:00.000Z'), wide = '\u0001'.repeat(2000);
  // Generate the rows inside SQLite instead of constructing 1,564 Miniflare
  // statement proxies and retaining a separate copy of the error in each.
  const numbers = 'WITH RECURSIVE numbers(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM numbers WHERE i+1<?)';
  await local.db.batch([
    local.db.prepare(`${numbers}
      INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status)
      SELECT printf('00000000-0000-4000-8000-%012d',10000+i),?,'youtube',printf('bulkvid%04d',i),'Bulk '||i,'live'
      FROM numbers`).bind(500, CH),
    local.db.prepare(`${numbers}, kinds(k,kind) AS (VALUES(0,'live'),(1,'scheduled'))
      INSERT INTO public__notification_outbox(id,stream_id,kind,created_at,settled_at,outcome,attempts,last_error)
      SELECT printf('00000000-0000-4000-8000-%012d',11000+2*i+k),printf('00000000-0000-4000-8000-%012d',10000+i),
             kind,'2026-10-06T08:00:00.000000Z',NULL,NULL,3,?
      FROM numbers CROSS JOIN kinds`).bind(500, wide),
    local.db.prepare(`${numbers}
      INSERT INTO public__worker_job_run(job_name,slot_at,last_started_at,last_finished_at,last_status,last_error,updated_at)
      SELECT printf('bulk-job-%02d',i),'2026-10-06T10:00:00.000000Z','2026-10-06T10:00:05.000000Z',
             '2026-10-06T10:01:00.000000Z','failed',?,'2026-10-06T10:01:00.000000Z'
      FROM numbers`).bind(64, wide),
  ]);
  t.after(() => local.db.batch([
    local.db.prepare("DELETE FROM public__notification_outbox WHERE created_at >= '2026-10-06'"),
    local.db.prepare("DELETE FROM public__stream WHERE platform_video_id LIKE 'bulkvid%'"),
    local.db.prepare("DELETE FROM public__worker_job_run WHERE job_name LIKE 'bulk-job-%'"),
  ]));

  const r = await call(['capture', '--out', capturePath('bulk.json')], {now: at});
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.rows['public.notification_outbox'], 1000);
  assert.equal(r.output.rows['public.worker_job_run'], 64);
  assert.ok(local.log.responseBytes <= 4 * 1024 * 1024 && statSync(capturePath('bulk.json')).size <= 4 * 1024 * 1024);
  t.diagnostic(JSON.stringify({responseBytes: local.log.responseBytes, captureBytes: statSync(capturePath('bulk.json')).size}));
  const saved = JSON.parse(readFileSync(capturePath('bulk.json'), 'utf8')).rows;
  assert.ok([...saved['public.notification_outbox'], ...saved['public.worker_job_run']].every(row => row.last_error === cut(wide)));

  const before = await snapshot();
  const dry = await call(['carry', '--capture', capturePath('bulk.json')], {now: new Date(at.valueOf() + 60_000)});
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.output));
  assert.equal(dry.output.tables['public.worker_job_run'].insert, 64);
  assert.equal(dry.output.tables['public.notification_outbox'].missingStream, 1000); // PostgreSQL never saw these streams
  assert.deepEqual(await snapshot(), before);
});

test('captures near the Pacific turnover, modified captures and stale quota days are refused or skipped', {skip}, async () => {
  for (const at of ['2026-10-04T06:57:00.000Z', '2026-10-03T07:02:00.000Z']) {
    const r = await call(['capture', '--out', capturePath('turnover.json')], {now: new Date(at)});
    assert.equal(r.exitCode, 1);
    assert.match(r.output.reason, /turnover/);
  }
  assert.equal(existsSync(capturePath('turnover.json')), false);

  const text = readFileSync(capturePath('capture.json'), 'utf8');
  writeFileSync(capturePath('tampered.json'), text.replace('"ordinary":4000', '"ordinary":4100'), {mode: 0o600});
  assert.notEqual(readFileSync(capturePath('tampered.json'), 'utf8'), text);
  const tampered = await call(['carry', '--capture', capturePath('tampered.json')]);
  assert.equal(tampered.exitCode, 1);
  assert.match(tampered.output.reason, /modified/);
  const old = await call(['carry', '--capture', capturePath('capture.json')], {now: new Date('2026-10-04T03:00:00.000Z')});
  assert.equal(old.exitCode, 1);
  assert.match(old.output.reason, /older than/);

  // Captured 20 minutes before the turnover, planned 10 minutes after it: quota rows and today's outbox
  // belong to a Pacific day that has ended and are skipped; the job slots are still the current ones.
  const late = await call(['capture', '--out', capturePath('late.json')], {now: new Date('2026-10-04T06:40:00.000Z')});
  assert.equal(late.exitCode, 0, JSON.stringify(late.output));
  const next = await call(['carry', '--capture', capturePath('late.json')], {now: new Date('2026-10-04T07:10:00.000Z')});
  assert.equal(next.exitCode, 0, JSON.stringify(next.output));
  assert.equal(next.output.quotaDay, '2026-10-04');
  assert.equal(next.output.skipped.reason, 'quota-day-turned-over');
  assert.ok(next.output.skipped.tables.includes('public.youtube_admission_day') && next.output.skipped.tables.includes('public.notification_outbox'));
  assert.equal(next.output.tables['public.youtube_admission_day'], undefined);
  assert.equal(next.output.tables['public.worker_job_run'].d1Rows, 5);
});

// Review round 1 on #1385: a capture is the only copy of D1's state once the
// transport closes, so it is reported only when every byte is on disk; a short
// write is a failed capture that leaves no file behind.
test('a capture that cannot be written completely fails and leaves no file; a writer that writes in pieces still completes', async () => {
  const {writeCapture} = await import(cli);
  const dir = mkdtempSync((existsSync('/private/tmp') ? '/private/tmp' : tmpdir()) + '/carry-capture-write-');
  try {
    const capture = {version: 1, tool: 'd1-rollback-carry-over', padding: 'x'.repeat(4096)};
    const { writeSync } = await import('node:fs');
    const pieces = join(dir, 'pieces.json');
    writeCapture(pieces, capture, {write: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, Math.min(length, 100))});
    assert.deepEqual(JSON.parse(readFileSync(pieces, 'utf8')), capture);
    assert.equal(statSync(pieces).mode & 0o777, 0o600);
    const stalled = join(dir, 'stalled.json');
    let calls = 0;
    assert.throws(() => writeCapture(stalled, capture, {write: (fd, buffer, offset, length) => (calls++ ? 0 : writeSync(fd, buffer, offset, Math.min(length, 1000)))}), /written completely/);
    assert.equal(existsSync(stalled), false, 'a short capture is removed');
    // A real short write: the file-size limit cuts the write at 1 KiB.
    const limited = join(dir, 'limited.json');
    const script = `import(${JSON.stringify(cli)}).then(m=>{try{m.writeCapture(${JSON.stringify(limited)},${JSON.stringify(capture)});console.log('captured')}catch(e){console.log('refused:'+e.message)}})`;
    const child = spawnSync('bash', ['-c', `ulimit -f 1 && exec ${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(script)}`], {encoding: 'utf8'});
    assert.match(child.stdout, /^refused:.*written completely/m, child.stdout + child.stderr);
    assert.equal(existsSync(limited), false, 'nothing truncated is left behind');
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
