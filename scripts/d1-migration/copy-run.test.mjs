/**
 * Full-copy operator CLI against a real local PostgreSQL 17 and real local
 * workerd D1. Synthetic data only; no provider, network or hosted call.
 *
 * Failure modes recorded before the implementation:
 * - a work directory inside a git worktree, not owner-only, or not ours -> refused;
 *   an existing artifact is never replaced;
 * - connection details on the command line or from a .env file -> never used;
 * - a source whose live catalog differs from the fixture -> refused before any row is read,
 *   and again inside the export snapshot if it changed after the plan;
 * - no explicit byte budget, or an estimate above it -> no export;
 * - the source grows after the plan -> the export stops before exceeding the budget,
 *   the snapshot directory is failed and its id can never be reused;
 * - a row larger than a page -> export stops naming the table; the key stays in the private directory;
 * - a modified, missing or foreign-snapshot page file, or a modified manifest -> refused;
 * - an interrupted import resumes with zero repeated writes; a lost acknowledgement is
 *   reconciled by receipt and never sent again;
 * - a second snapshot on a populated target -> refused before any write;
 * - import through the signed remote transport respects its statement/size limits;
 * - a failed or incomplete verification exits non-zero and never prints "verified";
 * - no secret and no row content ever reaches stdout or stderr;
 * - (first hosted rehearsal, 2026-10-02) the emitted files applied exactly as the runbook says
 *   stored different text than the manifest pinned, and the provider's internal tables were
 *   fingerprinted: see the operator-file tests near the end;
 * - (hosted rehearsal on production data, 2026-10-02) importing rows fired runtime triggers that
 *   write copied tables: `verify` failed on `public.external_streamer_live_state`, where 36 rows had
 *   `wanted_until`/`event_until` moved to import time + 1 hour by `app_external_live_collaborator_insert`.
 *   The synthetic source had no row that met such a trigger's condition; it has now (seedSource), and
 *   the import-trigger tests near the end add the time-dependent ones.
 */
import { pg17Bin as pgBin } from '../test-helpers/postgres17.mjs';
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createContract, createExportQuery, prepareChunk, TransferValueError, UNREPRESENTABLE} from './transfer.mjs';
import {copyHash, dependencyOrder, importSchemaFingerprint, schemaFingerprint} from './copy-manifest.mjs';
import {readTargetSchema} from './copy-verifier.mjs';
import {run} from './copy-run.mjs';
import {CopyRunError, openWorkDir} from './copy-run-workdir.mjs';
import {catalogQueries, rowLimitFor, sourceUsage} from './copy-run-source.mjs';
import {loadRuntime, openRehearsalTarget, openRemoteTargetFromEnv, parseSchemaFile} from './copy-run-target.mjs';

const cli = fileURLToPath(new URL('./copy-run.mjs', import.meta.url)), repo = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url))), contract = createContract(catalog), TABLES = contract.tables.length;
const postgres = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('postgres');
const tools = createRequire(createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('wrangler/package.json'));
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0'), q = s => '"' + s.replaceAll('"', '""') + '"';
const PASSWORD = 'pwMARKERd1copySecret', ROW = 'ROWMARK', SOURCE_ID = id(10), NAMESPACE = 'copy-run-local';
const mode = path => statSync(path).mode & 0o777;
const json = (dir, rel) => JSON.parse(readFileSync(join(dir, rel), 'utf8'));
const ledger = (dir, name) => readFileSync(join(dir, 'ledger', name + '.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const walk = dir => readdirSync(dir, {withFileTypes: true}).flatMap(entry => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));

async function localDatabase({script, bindings} = {}) {
  const {Miniflare, convertV4MiniflareOptions} = tools('miniflare');
  const options = convertV4MiniflareOptions({cf: false, workers: [{name: 'copy-run-test', modules: true, script: script ?? 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: {APP_DB: 'copy-run-test'}, ...(bindings ? {bindings} : {})}]});
  const miniflare = new Miniflare({...options, telemetry: {enabled: false}});
  return {miniflare, db: await miniflare.getD1Database('APP_DB')};
}

/** A D1 client that records what reaches the database and can lose a connection or an acknowledgement. */
function observed(db) {
  const inner = new WeakMap(), state = {attempt: 0, failBefore: null, loseAfter: null, loseOnce: null, failReads: 0, failedReads: 0, forwarded: [], rowsWritten: 0, batches: 0,
    beforeChunk: null, beforeSql: null, afterLoss: null, onLoseOnce: null, legacyReceipt: false};
  const note = result => { for (const item of Array.isArray(result) ? result : [result]) state.rowsWritten += item?.meta?.rows_written ?? 0; return result; };
  // Schema hashing and preparation of hundreds of freeze triggers can outlast the
  // local Miniflare client's idle socket. Process pending close events before each
  // proxy call. Forward every request once so the injected faults keep their meaning.
  const wrap = (statement, sql, values = []) => {
    const wrapped = {
      bind: (...v) => wrap(statement.bind(...v), sql, v),
      all: async () => { await new Promise(setImmediate); return note(await statement.all()); },
      run: async () => { await new Promise(setImmediate); return note(await statement.run()); },
      first: async (...args) => { await new Promise(setImmediate); return statement.first(...args); },
      raw: async (...args) => { await new Promise(setImmediate); return statement.raw(...args); },
    };
    inner.set(wrapped, {statement, sql, values});
    return wrapped;
  };
  return {state, db: {
    prepare: sql => { state.prepared = (state.prepared ?? 0) + 1; return wrap(db.prepare(sql), sql); },
    batch: async list => {
      await new Promise(setImmediate);
      const items = list.map(statement => inner.get(statement));
      state.batches++;
      if (!items[0].sql.startsWith('INSERT INTO _d1_import_chunk')) {
        // Something changes the target just before this request reaches it (for example a restore, or a hand-made trigger).
        if (state.beforeSql && items.some(item => item.sql.startsWith(state.beforeSql.prefix))) { const hook = state.beforeSql; state.beforeSql = null; await hook.run(); }
        // A read-only batch (the proof) whose request never gets a reply: nothing was written, there is nothing to reconcile.
        if (state.failReads > 0 && items.every(item => /^\s*(?:SELECT|WITH)\b/i.test(item.sql))) { state.failReads--; state.failedReads++; throw new Error('injected: no reply to a read-only batch ' + ROW); }
        const result = note(await db.batch(items.map(item => item.statement)));
        // The batch committed; only its acknowledgement is lost.
        if (state.loseOnce && items[0].sql.startsWith(state.loseOnce)) { state.loseOnce = null; await state.onLoseOnce?.(); state.onLoseOnce = null; throw new Error('injected: acknowledgement lost ' + ROW); }
        return result;
      }
      state.attempt++;
      if (state.failBefore === state.attempt) throw new Error('injected: connection lost before dispatch ' + ROW);
      // Something else changes the target after the tool's last read and before this chunk's batch reaches it.
      if (state.beforeChunk?.attempt === state.attempt) await state.beforeChunk.run();
      let statements = items.map(item => item.statement);
      if (state.legacyReceipt) {
        // An older importer: the same chunk, with the receipt statement of the tool version before 2026-10-02 (verbatim).
        const [table, sequence, hash, previousHash, rowCount] = items[0].values;
        statements = [db.prepare(OLDER_RECEIPT_SQL).bind(table, sequence, hash, previousHash, rowCount, 'snap-base', contract.hash, sequence, table, table, sequence - 1, previousHash, table, sequence), ...statements.slice(1)];
      }
      const result = note(await db.batch(statements));
      state.forwarded.push(items[0].values[0] + '#' + items[0].values[1]);
      if (state.loseAfter === state.attempt) { await state.afterLoss?.(); throw new Error('injected: acknowledgement lost ' + ROW); }
      return result;
    },
  }};
}

// The receipt statement of the tool version before 2026-10-02 (`git show 246911f5:scripts/d1-migration/transfer.mjs`), verbatim.
const OLDER_RECEIPT_SQL = 'INSERT INTO _d1_import_chunk(table_name,sequence,chunk_hash,previous_hash,row_count,admitted) VALUES(?,?,?,?,?,CASE WHEN EXISTS(SELECT 1 FROM _d1_import_state WHERE id=1 AND snapshot_id=? AND catalog_hash=?) AND ((?=0 AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=?)) OR EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=? AND sequence=? AND chunk_hash=?)) AND NOT EXISTS(SELECT 1 FROM _d1_import_chunk WHERE table_name=? AND sequence>=?) THEN 1 ELSE 0 END)';

async function createSource(pg) {
  // Supabase-shaped auth.users: the columns the seed reads to admit confirmed, live identities.
  await pg.unsafe('CREATE SCHEMA cursor_review;CREATE SCHEMA subtitle_runner_api;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY,email_confirmed_at timestamptz,phone_confirmed_at timestamptz,deleted_at timestamptz,last_sign_in_at timestamptz)');
  const blocked = readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql', import.meta.url), 'utf8').match(/CREATE OR REPLACE FUNCTION public\.is_blocked_kamito_account_url[\s\S]*?\$function\$;/)[0];
  await pg.unsafe(blocked);
  for (const e of catalog.enums) await pg.unsafe('CREATE TYPE ' + q(e.schema) + '.' + q(e.name) + ' AS ENUM(' + e.labels.map(x => "'" + x.replaceAll("'", "''") + "'").join(',') + ')');
  for (const key of dependencyOrder(catalog).tables) {
    const table = catalog.tables.find(x => x.schema + '.' + x.name === key), defs = table.columns.map(c => q(c.name) + ' ' + c.type + (c.nullable ? '' : ' NOT NULL') + (c.default ? ' DEFAULT ' + c.default : ''));
    for (const c of table.constraints.filter(c => ['p', 'u', 'c', 'f'].includes(c.kind))) defs.push('CONSTRAINT ' + q(c.name) + ' ' + c.definition);
    await pg.unsafe('CREATE TABLE ' + q(table.schema) + '.' + q(table.name) + '(' + defs.join(',') + ')');
  }
  // No Auth deletion outbox: the owner chose the D1-first operator runbook (2026-10-01).
}

const NAMES = ['雪 Café', '한국어 채널', 'Ωμέγα Ελληνικά', 'قناة عربية', 'emoji 🎵🎤', 'Ｆｕｌｌｗｉｄｔｈ', 'quote \' " \\ back'];
async function seedSource(pg) {
  const stamp = (day, micro) => `2026-09-${String(day).padStart(2, '0')}T01:02:03.${String(micro).padStart(6, '0')}Z`;
  // Two confirmed Auth users with profiles; a third exists unconfirmed, with no profile, and is not admitted.
  for (const n of [1, 8]) await pg.unsafe("INSERT INTO auth.users(id,email_confirmed_at) VALUES($1::text::uuid,'2026-09-01T00:00:00Z')", [id(n)]);
  await pg.unsafe('INSERT INTO auth.users(id) VALUES($1::text::uuid)', [id(9)]);
  for (let i = 0; i < 40; i++) {
    await pg.unsafe(`INSERT INTO public.channel(id,slug,display_name,description,primary_platform,review_status,aliases,signature_games,created_at,updated_at)
      VALUES($1::text::uuid,$2,$3,$4,$5::text::platform,'approved',$6::text::text[],$7::text::text[],$8::text::timestamptz,$8::text::timestamptz)`,
      [id(1000 + i), 'copy-ch-' + i, NAMES[i % NAMES.length] + ' ' + i, i % 3 ? ROW + ' 説明 ' + '雪'.repeat(i) : null, i % 2 ? 'twitch' : 'youtube',
        i % 4 === 0 ? null : i % 4 === 1 ? '{}' : '{"ＡＢＣ",NULL,"雪, \\"quoted\\""}', i % 5 === 0 ? '{"Apex","VALORANT"}' : null, stamp(1 + i % 28, 100000 + i)]);
    await pg.unsafe(`INSERT INTO public.channel_platform_link(id,channel_id,platform,platform_channel_id,platform_handle,last_polled_at,poll_interval_seconds)
      VALUES($1::text::uuid,$2::text::uuid,$3::text::platform,$4,$5,$6::text::timestamptz,$7::text::integer)`, [id(2000 + i), id(1000 + i), i % 2 ? 'twitch' : 'youtube', 'platform-channel-' + i, i % 3 ? '@handle' + i : null, i % 2 ? stamp(2, i + 1) : null, String(30 + i)]);
  }
  for (let i = 0; i < 120; i++) {
    const hidden = i % 17 === 0;
    await pg.unsafe(`INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,description,status,scheduled_start_at,actual_start_at,concurrent_viewers,youtube_evidence,is_hidden,hidden_reason,created_at,updated_at)
      VALUES($1::text::uuid,$2::text::uuid,$3::text::platform,$4,$5,$6,$7::text::stream_status,$8::text::timestamptz,$9::text::timestamptz,$10::text::integer,$11::text::smallint,$12::text::boolean,$13,$14::text::timestamptz,$14::text::timestamptz)`,
      [id(3000 + i), id(1000 + i % 40), i % 2 ? 'twitch' : 'youtube', 'copy-video-' + i, NAMES[i % NAMES.length] + ' 配信 #' + i,
        i >= 40 && i < 52 ? ROW + ' 日本語 🎵 ' + 'long description 長い説明 '.repeat(90) : i % 3 ? ROW + ' short ' + i : null, ['scheduled', 'live', 'ended'][i % 3], i % 3 === 0 ? stamp(20, i) : null, i % 3 ? stamp(21, 999999 - i) : null,
        i % 4 ? String(i * 1000) : null, String(i % 3), String(hidden), hidden ? 'youtube_no_show' : null, stamp(1 + i % 28, i)]);
  }
  // Rows that meet a runtime trigger's condition while they are imported (they did not exist before 2026-10-02, which is
  // why local rehearsals passed): external collaborators of live, visible streams on approved active channels, with the
  // external live queue enabled. A has a queue row the trigger would move to import time + 1 hour; B has none and would get one.
  await pg.unsafe('INSERT INTO public.external_live_control(id,enabled) VALUES(true,true)');
  for (const [n, name] of [[5001, 'collab_a'], [5002, 'collab_b'], [5003, 'polled_c']]) await pg.unsafe(`INSERT INTO public.external_streamer(id,raw_name,display_name,platform,platform_handle,platform_channel_id,review_status,created_at,updated_at) VALUES($1::text::uuid,$2,$2,'twitch',$2,$3,'approved','2026-09-10T00:00:00Z','2026-09-10T00:00:00Z')`, [id(n), name, String(n * 1000)]);
  for (const [n, stream, streamer] of [[5100, 3001, 5001], [5101, 3004, 5002]]) await pg.unsafe(`INSERT INTO public.stream_collaborator(id,stream_id,raw_name,confidence,review_status,created_at,external_streamer_id,source) VALUES($1::text::uuid,$2::text::uuid,'collab',0.9,'approved','2026-09-21T02:00:00Z',$3::text::uuid,'llm')`, [id(n), id(stream), id(streamer)]);
  await pg.unsafe(`INSERT INTO public.external_streamer_live_state(external_streamer_id,platform,account_key,state,requested_at,next_check_at,wanted_until,event_until) VALUES($1::text::uuid,'twitch','5001000','offline','2026-09-20T00:00:00Z','2026-09-20T00:10:00Z','2026-09-20T01:00:00.000001Z',NULL)`, [id(5001)]);
  await pg.unsafe(`INSERT INTO public.stream_viewer_snapshot(stream_id,sampled_at,viewers) SELECT $1::text::uuid,'2026-09-29T00:00:00.000001Z'::timestamptz+(g*interval '30.000007 seconds'),g*7 FROM generate_series(1,300) g`, [id(3001)]);
  await pg.unsafe(`INSERT INTO public.user_profile(id,supabase_user_id,username,display_name,subtitle_appearance) VALUES($1::text::uuid,$2::text::uuid,'copy-user','Copy user ${ROW}',NULL),($3::text::uuid,$4::text::uuid,'second-user','二人目',$5::text::jsonb)`, [id(4), id(1), id(40), id(8), '{"size":1.50,"big":9007199254740993}']);
  for (let i = 0; i < 3; i++) await pg.unsafe('INSERT INTO public.stream_note(id,user_id,stream_id,body,position_seconds) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5::text::integer)', [id(50 + i), id(i ? 40 : 4), id(3000 + i), 'private copy note ' + ROW + ' ' + i, i ? String(i * 90) : null]);
  for (let i = 0; i < 6; i++) await pg.unsafe('INSERT INTO public.song(id,canonical_title,original_artist,song_type,release_year,external_ids) VALUES($1::text::uuid,$2,$3,$4,$5::text::integer,$6::text::jsonb)', [id(60 + i), NAMES[i] + ' song', i % 2 ? 'アーティスト' : null, ['cover', 'original', 'group_release'][i % 3], i ? String(2000 + i) : null, i ? '{"large":9007199254740993,"ratio":0.10}' : '{}']);
  for (let i = 0; i < 5; i++) await pg.unsafe('INSERT INTO public.song_tag(song_id,tag) VALUES($1::text::uuid,$2)', [id(60 + i % 3), 'タグ-' + i]);
  await pg.unsafe(`INSERT INTO public.release_note(id,release_date,status,items,published_at) VALUES($1::text::uuid,'2026-09-28','published',$2::text::jsonb,'2026-09-28T12:00:00.123456Z'),($3::text::uuid,'2026-09-29','draft','[]',NULL)`, [id(70), '[{"title":"雪 リリース","n":1.0,"tags":["a",null]}]', id(71)]);
  await pg.unsafe(`INSERT INTO cursor_review.config(id,mode,url,api_key) VALUES(true,'active','https://api.cursor.com/synthetic-local-only','synthetic-local-only-${ROW}')`);
  await pg.unsafe(`INSERT INTO public.youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count,updated_at) VALUES('2026-09-27','sfx-${ROW}-a',5,1,'2026-09-27T12:00:00.123456Z'),('2026-09-27','sfx-${ROW}-b',7,2,'2026-09-27T12:00:01.000001Z'),('2026-09-28','sfx-${ROW}-a',0,0,'2026-09-28T00:00:00.000000Z')`);
  await pg.unsafe(`INSERT INTO public.google_youtube_quota_day(project_id,usage_date,units_used,observed_through,complete) VALUES('project-${ROW}','2026-09-27',9007199254740993,'2026-09-28T00:00:00.000009Z',true),('project-${ROW}','2026-09-28',NULL,NULL,false)`);
  await pg.unsafe(`INSERT INTO public.mlingo_sync(code,data,updated,created_at) VALUES('code-a',$1::text::jsonb,9223372036854775807,NULL),('code-b','{"empty":{}}',0,'2026-09-01T00:00:00.5Z')`, ['{"n":12345678901234567890,"nested":{"雪":[1,2.50,null,"' + ROW + '"]}}']);
  await pg.unsafe(`INSERT INTO public.worker_job_run(job_name,slot_at,last_started_at,last_finished_at,last_status,last_error) VALUES('job-a','2026-09-29T00:00:00Z','2026-09-29T00:00:01.000001Z','2026-09-29T00:00:02.999999Z','ok',NULL),('job-b','2026-09-29T00:00:00Z','2026-09-29T00:00:01Z',NULL,'running','${ROW} error 文字')`);
  for (let i = 0; i < 3; i++) await pg.unsafe('INSERT INTO public.websub_event(id,platform,platform_channel_id,platform_video_id,published_at,received_at) VALUES($1::text::uuid,$2::text::platform,$3,$4,$5::text::timestamptz,$6::text::timestamptz)', [id(80 + i), i ? 'youtube' : 'twitch', 'platform-channel-' + i, 'push-video-' + i, i ? stamp(3, i) : null, stamp(4, i)]);
  await pg.unsafe(`INSERT INTO public.category_art(game_key,twitch_game_id,matched_name,box_art_url,source) VALUES('apex','1','Apex Legends','https://static.example/${ROW}.jpg','igdb'),('雪ゲーム',NULL,NULL,NULL,'manual')`);
  for (let i = 0; i < 3; i++) await pg.unsafe('INSERT INTO public.stream_classification(stream_id,stream_type,confidence,model,raw_json) VALUES($1::text::uuid,$2,$3::text::real,$4,$5::text::jsonb)', [id(3000 + i), 'game', ['0.1', '1', '0'][i], 'model-' + i, '{"score":0.30,"id":' + (9007199254740993n + BigInt(i)) + '}']);
}
async function countRows(pg) {
  let total = 0;
  for (const table of contract.tables) total += Number((await pg.unsafe(`SELECT count(*)::text n FROM ${q(table.key.split('.')[0])}.${q(table.key.split('.').slice(1).join('.'))}`))[0].n);
  return total;
}

const skip = !pgBin ? 'Local PostgreSQL 17 required; there is no hosted fallback' : false;
let root;
const transcript = [], databases = [];
let started = false, pg, other, url, port, expectedRows;
// Results later tests build on: the process-entry run, and one shared small-page export.
let full, base, basePlan, baseExport;
const pgRun = (name, args) => { const r = spawnSync(pgBin + '/' + name, args, {encoding: 'utf8', env: {PATH: process.env.PATH, TMPDIR: tmpdir(), LC_ALL: 'C', LANG: 'C'}, timeout: 60000}); assert.equal(r.status, 0, r.stderr || r.stdout); };
const spawnCli = (args, env = {}, cwd = root) => {
  const r = spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8', env: {PATH: process.env.PATH, ...env}, cwd, timeout: 240000});
  transcript.push(r.stdout, r.stderr);
  const text = r.status === 0 ? r.stdout : r.stderr;
  let out = null;
  try { out = JSON.parse(text); } catch { /* asserted by the caller */ }
  return {status: r.status, stdout: r.stdout, stderr: r.stderr, out};
};
const call = async (args, options = {}) => {
  const r = await run(args, {env: {D1_COPY_SOURCE_URL: url}, ...options});
  transcript.push(JSON.stringify(r.output));
  return r;
};
// A copied work directory stands in for the same operator directory at an earlier point; restore its owner-only modes.
const copyWork = (from, name) => {
  const to = join(root, name), fix = dir => { chmodSync(dir, 0o700); for (const entry of readdirSync(dir, {withFileTypes: true})) entry.isDirectory() ? fix(join(dir, entry.name)) : chmodSync(join(dir, entry.name), 0o600); };
  cpSync(from, to, {recursive: true}); fix(to);
  return to;
};
const target = async options => { const local = await localDatabase(options); databases.push(local.miniflare); return local; };

// One disposable loopback PostgreSQL 17 cluster and its synthetic data, shared by every test below (they run in order).
before(async () => {
  if (skip) return;
  root = mkdtempSync((existsSync('/private/tmp') ? '/private/tmp' : tmpdir()) + '/copy-run-');
  base = join(root, 'w-base');
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  pgRun('initdb', ['-D', root + '/pg', '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  pgRun('pg_ctl', ['-D', root + '/pg', '-l', root + '/postgres.log', '-o', `-h 127.0.0.1 -p ${port} -k ${root}`, '-w', 'start']);
  started = true;
  url = `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres`;
  const options = {host: '127.0.0.1', port, database: 'postgres', username: 'postgres', max: 1, prepare: false, onnotice: () => {}};
  pg = postgres(options); other = postgres(options);
  await createSource(pg);
  await seedSource(pg);
  expectedRows = await countRows(pg);
  assert.ok(expectedRows > 500);
});
after(async () => {
  await pg?.end({timeout: 2}); await other?.end({timeout: 2});
  for (const miniflare of databases) await miniflare.dispose();
  if (started) pgRun('pg_ctl', ['-D', root + '/pg', '-m', 'immediate', '-w', 'stop']);
  if (root) rmSync(root, {recursive: true, force: true});
});

test('work directory is private, outside every git worktree, and never overwritten; secrets come only from the environment', {skip}, async t => {
  assert.match((await call(['status', '--work-dir', join(repo, 'output', 'copy-run-inside-repo')])).output.reason, /outside every git worktree/);
  assert.equal(existsSync(join(repo, 'output', 'copy-run-inside-repo')), false);
  assert.equal((await call(['status', '--work-dir', 'relative/path'])).exitCode, 2);
  const leaked = await call(['plan', '--work-dir', join(root, 'never'), '--source-url', `postgres://u:${PASSWORD}@example.invalid/db`]);
  assert.equal(leaked.exitCode, 2);
  assert.match(leaked.output.reason, /environment variables only/);
  assert.equal(existsSync(join(root, 'never')), false);

  // No environment variable: refused naming the variable only. A .env file in the working directory is not read.
  const envDir = join(root, 'cwd-with-env');
  mkdirSync(envDir);
  writeFileSync(join(envDir, '.env'), `D1_COPY_SOURCE_URL=${url}\n`);
  writeFileSync(join(envDir, '.env.local'), `D1_COPY_SOURCE_URL=${url}\n`);
  const unset = spawnCli(['plan', '--rehearsal', '--work-dir', join(root, 'w-env')], {}, envDir);
  assert.equal(unset.status, 1);
  assert.equal(unset.out.reason, 'source connection is not configured');
  assert.equal(unset.out.variable, 'D1_COPY_SOURCE_URL');
  assert.equal(mode(join(root, 'w-env')), 0o700);
  assert.equal(mode(join(root, 'w-env', 'workdir.json')), 0o600);
  assert.equal(existsSync(join(root, 'w-env', 'plan')), false);
  assert.match((await call(['plan', '--rehearsal', '--work-dir', join(root, 'w-env')], {env: {D1_COPY_SOURCE_URL: 'postgres://u:p@db.example.invalid/x'}})).output.reason, /loopback/);
  assert.match((await call(['plan', '--work-dir', join(root, 'w-env')])).output.reason, /other mode/);

  // The remote target is configured by three environment variables; a refusal names the variable, never a value.
  await assert.rejects(openRemoteTargetFromEnv({}), error => error.reason === 'target connection is not configured' && error.fields.variable === 'D1_COPY_TARGET_URL');
  await assert.rejects(openRemoteTargetFromEnv({D1_COPY_TARGET_URL: 'https://copy-run.invalid/api/internal/d1', D1_COPY_TARGET_NAMESPACE: 'copy-run'}), error => error.fields.variable === 'D1_COPY_TARGET_SECRET');
  await assert.rejects(openRemoteTargetFromEnv({D1_COPY_TARGET_URL: 'http://copy-run.invalid/api/internal/d1', D1_COPY_TARGET_NAMESPACE: 'copy-run', D1_COPY_TARGET_SECRET: PASSWORD}), error => /invalid/.test(error.reason) && !JSON.stringify([error.reason, error.fields]).includes(PASSWORD));
  const configured = await openRemoteTargetFromEnv({D1_COPY_TARGET_URL: 'https://copy-run.invalid/api/internal/d1', D1_COPY_TARGET_NAMESPACE: 'copy-run', D1_COPY_TARGET_SECRET: 'e'.repeat(64)});
  assert.deepEqual([configured.transport, configured.rehearsal], ['remote', false]);

  const open = join(root, 'open-dir');
  mkdirSync(open, {mode: 0o755}); chmodSync(open, 0o755);
  assert.match((await call(['plan', '--rehearsal', '--work-dir', open])).output.reason, /mode 0700/);
  const foreign = join(root, 'foreign-dir');
  mkdirSync(foreign, {mode: 0o700}); writeFileSync(join(foreign, 'someone-elses-file'), 'x');
  assert.match((await call(['plan', '--rehearsal', '--work-dir', foreign])).output.reason, /not a copy-run work directory/);

  const workDir = openWorkDir(join(root, 'w-env'));
  try {
    workDir.writeNew('probe/artifact.json', {first: true});
    assert.throws(() => workDir.writeNew('probe/artifact.json', {second: true}), error => error instanceof CopyRunError && /nothing is overwritten/.test(error.reason));
    assert.deepEqual(json(workDir.root, 'probe/artifact.json'), {first: true});
    assert.equal(mode(join(workDir.root, 'probe')), 0o700);
    assert.equal(mode(join(workDir.root, 'probe/artifact.json')), 0o600);
    assert.throws(() => workDir.writeNew('../escape.json', {}), /invalid artifact path/);
    assert.throws(() => openWorkDir(join(root, 'w-env')), /locked by another run/);
    workDir.appendLedger('probe', {n: 1}); workDir.appendLedger('probe', {n: 2});
  } finally { workDir.release(); }
  // An edited ledger refuses every later command.
  const file = join(root, 'w-env', 'ledger', 'probe.jsonl');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"n":1', '"n":9'));
  const reopened = openWorkDir(join(root, 'w-env'));
  try { assert.throws(() => reopened.readLedger('probe'), /hash chain mismatch/); } finally { reopened.release(); }
});

test('schema drift gate: strict catalog hash for a real source, contract projection only for a loopback rehearsal', {skip}, async t => {
  // A production work directory compares the full live catalog; this synthetic source has no functions, indexes or policies.
  const strict = join(root, 'w-strict');
  const refused = await call(['plan', '--work-dir', strict]);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.output.code, 'catalog-drift');
  assert.equal(refused.output.driftGate, 'full-catalog-hash');
  assert.ok(refused.output.differingFunctions >= 58 && refused.output.differingTables >= 1);
  assert.notEqual(refused.output.liveCatalogHash, contract.hash);
  assert.equal(json(strict, 'plan/plan-0001.json').status, 'refused');
  assert.ok(json(strict, 'plan/plan-0001-drift.json').differing.functions.length >= 58);
  assert.match((await call(['export', '--work-dir', strict, '--snapshot-id', 's1', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', '999999999'])).output.reason, /latest plan was refused/);
  assert.match((await call(['schema', '--work-dir', strict, '--allow-incomplete-for-rehearsal'])).output.reason, /only when the target is a local rehearsal database/);
  assert.match((await call(['manifest', '--work-dir', strict, '--allow-incomplete-for-rehearsal'])).output.reason, /only when the target is a local rehearsal database/);
  assert.match((await call(['schema', '--work-dir', strict, '--apply-rehearsal'])).output.reason, /never applies a schema to a hosted database/);
  assert.equal(existsSync(join(strict, 'schema')), false);
  // buildSchema reports the runtime ready, so a production work directory may emit (never apply) the complete schema.
  const emitted = await call(['schema', '--work-dir', strict]);
  assert.deepEqual([emitted.exitCode, emitted.output.status, emitted.output.mode, emitted.output.runtimeReady, emitted.output.pending, emitted.output.appliedToRehearsal], [0, 'emitted', 'complete', true, 0, false]);
  assert.equal(readFileSync(join(strict, 'schema', '0001.sql'), 'utf8').includes('INCOMPLETE REHEARSAL SCHEMA'), false);
  const unconfigured = await call(['import', '--work-dir', strict]);
  assert.match(unconfigured.output.reason, /no completed snapshot/);
  assert.match((await call(['import', '--work-dir', strict], {inject: {target: {db: {}}}})).output.reason, /no completed snapshot|only in a rehearsal/);

  // Identical live catalog (served by a stand-in source): the strict gate admits it. One changed function fingerprint: refused.
  const queries = catalogQueries(), standIn = live => ({rehearsal: false, snapshot: fn => fn({query: async text => {
    if (text.startsWith('SET LOCAL')) return [];
    if (text.includes('pg_current_snapshot')) return [{snapshot: '10:10:', isolation: 'repeatable read', read_only: 'on', version: '170006'}];
    if (text === queries.select) return [{captured_at: 'x', bytes: 277523, catalog: live}];
    if (text === queries.digest) return [{bytes: 277523, digest: 'a'.repeat(64)}];
    if (text.includes('to_regclass')) return [{users: true}];
    if (text.includes('unconfirmed_profiles')) return [{identities: 0, orphan_profiles: 0, unconfirmed_profiles: 0}];
    if (text.includes('pg_stat_user_tables')) return [];
    if (text.includes('AS measured')) return [{rows: '0', bytes: '0', max_row: '0', lossy: '0'}];
    throw new Error('unexpected stand-in query');
  }})});
  const same = await call(['plan', '--work-dir', join(root, 'w-strict-same')], {inject: {source: standIn(structuredClone(catalog))}});
  assert.equal(same.exitCode, 0, JSON.stringify(same.output));
  assert.equal(same.output.driftGate, 'full-catalog-hash');
  assert.equal(same.output.liveCatalogHash, contract.hash);
  assert.equal(same.output.tables, TABLES);
  const drifted = structuredClone(catalog);
  drifted.functions[0].definitionMd5 = '0'.repeat(32);
  const one = await call(['plan', '--work-dir', join(root, 'w-strict-drift')], {inject: {source: standIn(drifted)}});
  assert.equal(one.exitCode, 1);
  assert.deepEqual([one.output.code, one.output.differingFunctions, one.output.differingTables], ['catalog-drift', 1, 0]);

  // Rehearsal: the transfer contract (tables, columns, types, keys, enums) must still match exactly.
  const work = join(root, 'w-drift');
  const first = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '16384']);
  assert.equal(first.exitCode, 0, JSON.stringify(first.output));
  assert.equal(first.output.driftGate, 'contract-projection');
  await pg.unsafe('ALTER TABLE public.category_art ADD COLUMN drift_probe text');
  const added = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '16384']);
  await pg.unsafe('ALTER TABLE public.category_art DROP COLUMN drift_probe');
  assert.deepEqual([added.exitCode, added.output.code, added.output.differingTables, added.output.differingFunctions], [1, 'catalog-drift', 1, 0]);
  assert.deepEqual(json(work, 'plan/plan-0002-drift.json').differing.tables, ['public.category_art']);
  const third = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '16384']);
  assert.equal(third.exitCode, 0);
  assert.equal(third.output.planId, 'plan-0003');
  assert.equal(third.output.sourceCatalogDigest, first.output.sourceCatalogDigest);

  // The catalog changes after the plan: the export proves it inside its own snapshot and reads no row.
  await pg.unsafe('CREATE INDEX drift_probe_idx ON public.category_art(source)');
  const stale = await call(['export', '--work-dir', work, '--snapshot-id', 'stale-plan', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(third.output.requiredBudgetBytes)]);
  await pg.unsafe('DROP INDEX public.drift_probe_idx');
  assert.equal(stale.exitCode, 1);
  assert.match(stale.output.reason, /catalog changed since the plan/);
  assert.equal(stale.output.snapshotState, 'failed');
  assert.equal(existsSync(join(work, 'snapshots/stale-plan/FAILED.json')), true);
  assert.equal(existsSync(join(work, 'snapshots/stale-plan/pages')), false);
  assert.equal(ledger(work, 'source').some(entry => entry.snapshotId === 'stale-plan' && entry.call === 'page'), false);
});

test('page sizing keeps every chunk inside one bounded D1 batch', {skip}, () => {
  const value = (c, i) => (c.type === 'uuid' ? id(i + 1) : c.type === 'timestamp with time zone' ? `2026-09-29T00:00:00.${String(i).padStart(6, '0')}Z` : c.type === 'date' ? '2026-09-29' : c.type === 'boolean' ? 'true'
    : ['integer', 'bigint', 'smallint'].includes(c.type) ? '1' : c.type === 'real' ? '0.5' : c.type === 'jsonb' ? '{}' : c.type.endsWith('[]') ? '{"dimensions":null,"items":[]}' : c.enumValues ? c.enumValues[0] : 'text ' + i);
  for (const key of ['public.clip_video', 'public.song', 'public.stream_viewer_snapshot']) {
    const table = contract.tables.find(x => x.key === key), limit = rowLimitFor(table);
    const rows = n => Array.from({length: n}, (_, i) => Object.fromEntries(table.columns.map(c => [c.name, c.nullable && !table.primaryKey.includes(c.name) ? null : value(c, i)])));
    const chunk = prepareChunk(contract, {snapshotId: 's', catalogHash: contract.hash, table: key, sequence: 0, previousHash: null, rows: rows(limit), maxChunkBytes: 1_900_000});
    assert.ok(chunk.statements.length + 1 <= 100, key + ' ' + chunk.statements.length);
    if (limit < 1000) assert.ok(prepareChunk(contract, {snapshotId: 's', catalogHash: contract.hash, table: key, sequence: 0, previousHash: null, rows: rows(limit + Math.floor(100 / table.columns.length)), maxChunkBytes: 1_900_000}).statements.length + 1 > 100, key + ' limit is tight');
  }
});

test('full run through the process entry point: plan -> export -> manifest -> schema -> auth-seed -> import -> verify -> status', {skip}, async t => {
  const work = join(root, 'w-full'), env = {D1_COPY_SOURCE_URL: url}, began = Date.now();
  const plan = spawnCli(['plan', '--rehearsal', '--work-dir', work], env);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual([plan.out.status, plan.out.tables, plan.out.rows, plan.out.fitsBudget, plan.out.identities, plan.out.events, plan.out.orphanProfiles], ['planned', TABLES, expectedRows, null, 2, 0, 0]);
  assert.equal(mode(work), 0o700);
  const budget = String(plan.out.requiredBudgetBytes);

  // No row is read without an explicit budget that the estimate fits within.
  const noBudget = spawnCli(['export', '--work-dir', work, '--snapshot-id', 'snap-a', '--source-id', SOURCE_ID, '--namespace', NAMESPACE], env);
  assert.equal(noBudget.status, 1);
  assert.match(noBudget.out.reason, /explicit --max-source-bytes budget is required/);
  const small = spawnCli(['export', '--work-dir', work, '--snapshot-id', 'snap-a', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(plan.out.requiredBudgetBytes - 1)], env);
  assert.equal(small.status, 1);
  assert.match(small.out.reason, /does not fit within the source byte budget/);
  assert.equal(existsSync(join(work, 'snapshots')), false);
  // A profile whose Auth user exists but is unconfirmed is not a decided historical orphan: refused inside the snapshot.
  await pg.unsafe("INSERT INTO public.user_profile(id,supabase_user_id,username,display_name) VALUES($1::text::uuid,$2::text::uuid,'unconfirmed','未確認')", [id(5), id(9)]);
  const wrongSource = spawnCli(['export', '--work-dir', work, '--snapshot-id', 'snap-wrong', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', budget], env);
  await pg.unsafe('DELETE FROM public.user_profile WHERE id=$1::text::uuid', [id(5)]);
  assert.equal(wrongSource.status, 1);
  assert.match(wrongSource.out.reason, /unconfirmed or soft-deleted/);
  assert.equal(existsSync(join(work, 'snapshots/snap-wrong/pages')), false);

  // The refused attempt spent a few source bytes; the budget is admitted against the running total.
  const replanned = spawnCli(['plan', '--rehearsal', '--work-dir', work], env);
  assert.equal(replanned.status, 0, replanned.stderr);
  const exported = spawnCli(['export', '--work-dir', work, '--snapshot-id', 'snap-a', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--generation', id(20), '--max-source-bytes', String(replanned.out.requiredBudgetBytes)], env);
  assert.equal(exported.status, 0, exported.stderr);
  assert.deepEqual([exported.out.status, exported.out.tables, exported.out.rows, exported.out.identities, exported.out.events, exported.out.orphanProfiles], ['exported', TABLES, expectedRows, 2, 0, 0]);
  // The plan's server-side aggregate is the exact payload the export received.
  assert.equal(exported.out.payloadBytes, replanned.out.payloadBytes);
  assert.ok(exported.out.sourceBytes <= replanned.out.estimatedSourceBytes, 'estimate is an upper bound');
  assert.ok(exported.out.spentSourceBytes <= replanned.out.requiredBudgetBytes);
  assert.match(exported.out.sourceSnapshot, /^\d+:\d+:/);
  const seal = json(work, 'snapshots/snap-a/COMPLETE.json'), snapshot = json(work, 'snapshots/snap-a/snapshot.json');
  assert.deepEqual([snapshot.isolation, snapshot.readOnly], ['repeatable read', 'on']);
  assert.equal(seal.tables.length, TABLES);
  assert.ok(seal.tables.filter(table => table.rows === 0).length > 50, 'empty tables are exported with their terminal page');
  assert.ok(walk(work).every(file => (mode(file) & 0o077) === 0), 'every artifact is owner-only');
  const reused = spawnCli(['export', '--work-dir', work, '--snapshot-id', 'snap-a', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', '999999999'], env);
  assert.match(reused.out.reason, /snapshot id was already used/);

  // buildSchema reports the runtime ready: the manifest needs no rehearsal-only flag any more.
  assert.match(spawnCli(['import', '--work-dir', work]).out.reason, /no manifest exists/);
  const manifest = spawnCli(['manifest', '--work-dir', work]);
  assert.equal(manifest.status, 0, manifest.stderr);
  assert.deepEqual([manifest.out.status, manifest.out.rows, manifest.out.tables, manifest.out.schemaSource, manifest.out.excludedProfiles, manifest.out.tombstonedAuthIds], ['manifested', expectedRows, TABLES, 'expected', 0, 0]);
  // The manifest references pages; it holds no row data.
  assert.equal(readFileSync(join(work, 'manifest/snap-a/manifest.json'), 'utf8').includes(ROW), false);
  assert.equal(readdirSync(join(work, 'manifest/snap-a/references')).length, TABLES);
  assert.equal(readFileSync(join(work, 'manifest/snap-a/references', readdirSync(join(work, 'manifest/snap-a/references'))[0]), 'utf8').includes(ROW), false);
  assert.match(spawnCli(['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal']).out.reason, /already exists/);
  assert.match(spawnCli(['auth-seed', '--work-dir', work]).out.reason, /target schema does not match the manifest/);

  const schema = spawnCli(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal']);
  assert.equal(schema.status, 0, schema.stderr);
  assert.deepEqual([schema.out.status, schema.out.mode, schema.out.runtimeReady, schema.out.appliedToRehearsal], ['emitted', 'complete', true, true]);
  // Before the import the target holds the import-time schema: everything except the post-import triggers.
  assert.deepEqual([schema.out.appliedStep, schema.out.targetSchemaHash], ['import-time', manifest.out.importSchemaHash]);
  assert.notEqual(manifest.out.importSchemaHash, manifest.out.targetSchemaHash);
  const index = json(work, 'schema/index.json');
  assert.equal(index.files.reduce((n, file) => n + file.statements, 0) + index.postImport.statements, index.statements);
  assert.equal(index.postImport.statements, manifest.out.postImportTriggers);
  assert.equal(readFileSync(join(work, 'schema', index.files[0].name), 'utf8').includes('INCOMPLETE REHEARSAL SCHEMA'), false);
  assert.match(spawnCli(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal']).out.reason, /already applied/);

  assert.match(spawnCli(['import', '--work-dir', work]).out.reason, /run auth-seed first/);
  const seeded = spawnCli(['auth-seed', '--work-dir', work]);
  assert.equal(seeded.status, 0, seeded.stderr);
  assert.deepEqual([seeded.out.status, seeded.out.phase, seeded.out.identities, seeded.out.events, seeded.out.orphanTombstones], ['seeded', 'closed', 2, 0, 0]);
  assert.equal(spawnCli(['auth-seed', '--work-dir', work]).out.status, 'already-seeded');
  assert.match(spawnCli(['verify', '--work-dir', work]).out.reason, /import is not complete/);

  const imported = spawnCli(['import', '--work-dir', work]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual([imported.out.status, imported.out.applied, imported.out.skipped, imported.out.rows, imported.out.phase, imported.out.authEventsDelivered], ['imported', manifest.out.chunks, 0, expectedRows, 'identity-ready', 0]);
  assert.ok(imported.out.rowsWritten >= expectedRows && imported.out.sizeAfter > 0);
  const again = spawnCli(['import', '--work-dir', work]);
  assert.deepEqual([again.status, again.out.status, again.out.applied], [0, 'already-imported', 0]);

  // The runtime triggers an imported row would fire are created only now; the proof needs them.
  assert.match(spawnCli(['verify', '--work-dir', work]).out.reason, /post-import schema files are not applied/);
  const completed = spawnCli(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import']);
  assert.equal(completed.status, 0, completed.stderr);
  assert.deepEqual([completed.out.status, completed.out.appliedStep, completed.out.appliedStatements, completed.out.targetSchemaHash], ['already-emitted', 'post-import', index.postImport.statements, manifest.out.targetSchemaHash]);
  const verified = spawnCli(['verify', '--work-dir', work]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual([verified.out.status, verified.out.verification, verified.out.applicationTables, verified.out.applicationRows, verified.out.proofRowsWritten, verified.out.released, verified.out.activationAuthorized], ['verified', 'application-copy-verified', TABLES, expectedRows, 0, true, false]);
  const record = json(work, verified.out.artifact), {hash, ...core} = record;
  assert.equal(hash, copyHash(core));
  assert.equal(record.result.hash, verified.out.resultHash);
  assert.equal(readFileSync(join(work, verified.out.artifact + '.sha256'), 'utf8').trim(), verified.out.resultFileSha256);
  assert.equal(record.result.pending.length, 0);

  const status = spawnCli(['status', '--work-dir', work]);
  assert.equal(status.status, 0, status.stderr);
  const snap = status.out.snapshots.find(s => s.snapshotId === 'snap-a');
  assert.deepEqual([snap.state, snap.export.tablesExported, snap.import.state, snap.import.chunksAcknowledged, snap.import.tablesImported, snap.verification], ['complete', TABLES, 'complete', manifest.out.chunks, TABLES, 'verified']);
  assert.equal(status.out.snapshots.find(s => s.snapshotId === 'snap-wrong').state, 'failed');
  assert.equal(status.out.sourceLedger.totalBytes, exported.out.spentSourceBytes);
  assert.equal(status.out.sourceLedger.unsettledReservedBytes, 0);
  assert.ok(status.out.targetLedger.rowsWritten >= imported.out.rowsWritten);

  // The rows really are in the local D1, losslessly.
  const workDir = openWorkDir(work), local = await openRehearsalTarget(workDir);
  try {
    const first = (sql, ...values) => local.db.prepare(sql).bind(...values).first();
    assert.equal((await first('SELECT display_name FROM public__channel WHERE id=?', id(1000))).display_name, '雪 Café 0');
    assert.equal((await first('SELECT aliases FROM public__channel WHERE id=?', id(1002))).aliases, JSON.stringify(['ＡＢＣ', null, '雪, "quoted"']));
    assert.equal((await first('SELECT aliases FROM public__channel WHERE id=?', id(1000))).aliases, null);
    assert.equal((await first('SELECT CAST(units_used AS TEXT) n FROM public__google_youtube_quota_day WHERE usage_date=?', '2026-09-27')).n, '9007199254740993');
    assert.equal((await first("SELECT CAST(updated AS TEXT) n FROM public__mlingo_sync WHERE code='code-a'")).n, '9223372036854775807');
    assert.ok((await first("SELECT data FROM public__mlingo_sync WHERE code='code-a'")).data.includes('12345678901234567890'));
    assert.equal((await first('SELECT actual_start_at t FROM public__stream WHERE id=?', id(3001))).t, '2026-09-21T01:02:03.999998Z');
    assert.equal((await first('SELECT count(*) n FROM public__stream_viewer_snapshot')).n, 300);
    assert.equal((await first("SELECT api_key FROM cursor_review__config")).api_key, 'synthetic-local-only-' + ROW);
    // Only the two confirmed Auth users are admitted; the unconfirmed one is neither an identity nor a barrier.
    assert.equal((await first('SELECT count(*) n FROM app_auth_identity WHERE id IN (?,?)', id(1), id(8))).n, 2);
    assert.equal((await first('SELECT count(*) n FROM app_auth_identity')).n, 2);
    assert.equal((await first('SELECT count(*) n FROM app_auth_identity_tombstone')).n, 0);
    assert.equal((await readTargetSchema(local.db)).hash, manifest.out.targetSchemaHash, 'the freeze was released');
  } finally { await local.close(); workDir.release(); }

  // The emitted files, applied in order to an empty database, produce exactly the schemas the manifest pinned: import-time, then final.
  const fresh = await target();
  for (const file of index.files) for (const sql of parseSchemaFile(readFileSync(join(work, 'schema', file.name), 'utf8'))) await fresh.db.prepare(sql).run();
  assert.equal((await readTargetSchema(fresh.db)).hash, manifest.out.importSchemaHash);
  // The post-import file opens with a gate: on a database without a completed import it fails before any trigger exists.
  const postImport = index.postImport.files.flatMap(file => parseSchemaFile(readFileSync(join(work, 'schema/post-import', file.name), 'utf8')));
  assert.match(postImport[0], /^SELECT CASE WHEN EXISTS\(/);
  assert.equal(postImport.filter(sql => sql.startsWith('CREATE TRIGGER ')).length, index.postImport.statements);
  await assert.rejects(fresh.db.prepare(postImport[0]).run(), /JSON/i);
  for (const sql of postImport.filter(sql => sql.startsWith('CREATE TRIGGER '))) await fresh.db.prepare(sql).run();
  assert.equal((await readTargetSchema(fresh.db)).hash, manifest.out.targetSchemaHash);

  const entries = ledger(work, 'target'), phase = pick => entries.filter(pick).reduce((total, entry) => ({calls: total.calls + (entry.calls ?? 0), rowsRead: total.rowsRead + (entry.rowsRead ?? 0), rowsWritten: total.rowsWritten + (entry.rowsWritten ?? 0)}), {calls: 0, rowsRead: 0, rowsWritten: 0});
  const targetPhases = {schemaApply: phase(e => e.step === 'schema-apply-rehearsal'), authSeed: phase(e => e.step === 'auth-seed'), importGates: phase(e => e.step === 'import' && e.phase === 'begin'), importChunks: phase(e => e.step === 'import' && e.phase === 'chunk'),
    importAuthFinish: phase(e => e.step === 'import' && e.phase === 'auth-finish'), verifyFreeze: phase(e => e.step === 'verify' && e.phase === 'freeze'), verifyProof: phase(e => e.step === 'verify' && e.phase === 'proof'), verifyRelease: phase(e => e.step === 'verify' && e.phase === 'release')};
  const byTable = new Map();
  for (const entry of entries.filter(e => e.step === 'import' && e.phase === 'chunk')) { const t = byTable.get(entry.table) ?? {table: entry.table, rows: 0, rowsRead: 0, rowsWritten: 0}; t.rows += entry.rows; t.rowsRead += entry.rowsRead; t.rowsWritten += entry.rowsWritten; byTable.set(entry.table, t); }
  targetPhases.importHeaviestTables = [...byTable.values()].sort((a, b) => b.rowsRead - a.rowsRead).slice(0, 5);
  full = {plan: replanned.out, exported: exported.out, manifest: manifest.out, schema: schema.out, seeded: seeded.out, imported: imported.out, verified: verified.out, status: status.out, targetPhases, wallMs: Date.now() - began};
  t.diagnostic(JSON.stringify({measured: 'process-entry rehearsal, default 262144-byte pages', rows: expectedRows, tables: TABLES,
    plan: {payloadBytes: full.plan.payloadBytes, plannedPages: full.plan.plannedPages, estimatedSourceBytes: full.plan.estimatedSourceBytes, planSourceBytes: full.plan.planSourceBytes},
    export: {pages: full.exported.pages, calls: full.exported.calls, payloadBytes: full.exported.payloadBytes, sourceBytes: full.exported.sourceBytes, elapsedMs: full.exported.elapsedMs},
    manifest: {chunks: full.manifest.chunks, commandBytes: full.manifest.commandBytes, fileBytes: full.manifest.manifestFileBytes},
    import: {calls: full.imported.calls, rowsRead: full.imported.rowsRead, rowsWritten: full.imported.rowsWritten, sizeAfter: full.imported.sizeAfter, elapsedMs: full.imported.elapsedMs},
    verify: {statements: full.verified.statements, proofCalls: full.verified.proofCalls, proofRowsRead: full.verified.proofRowsRead, calls: full.verified.calls, rowsRead: full.verified.rowsRead, rowsWritten: full.verified.rowsWritten, sizeAfter: full.verified.sizeAfter},
    targetPhases, sourceLedger: {totalBytes: full.status.sourceLedger.totalBytes, byPhase: full.status.sourceLedger.byPhase, calls: full.status.sourceLedger.calls}, targetLedger: full.status.targetLedger, wallMs: full.wallMs}));
});

// One shared export with small pages: several pages per table, adaptive limits, and a concurrent source write.
test('export is one repeatable-read snapshot: a concurrent source write is not copied', {skip}, async t => {
  basePlan = await call(['plan', '--rehearsal', '--work-dir', base, '--page-bytes', '16384', '--source-id', SOURCE_ID, '--namespace', NAMESPACE]);
  assert.equal(basePlan.exitCode, 0, JSON.stringify(basePlan.output));
  // The source id and namespace are operator pins (no source-side Auth bridge holds them): only their form is checked.
  const badPin = await call(['plan', '--rehearsal', '--work-dir', join(root, 'w-binding'), '--source-id', 'not-a-uuid']);
  assert.equal(badPin.exitCode, 2);assert.match(badPin.output.reason, /source id/);
  baseExport = await call(['export', '--work-dir', base, '--snapshot-id', 'snap-base', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--generation', id(21), '--max-source-bytes', String(basePlan.output.requiredBudgetBytes)],
    {inject: {hooks: {afterSnapshot: () => other.unsafe("UPDATE public.channel SET display_name='newer live source' WHERE id=$1::text::uuid", [id(1000)])}}});
  assert.equal(baseExport.exitCode, 0, JSON.stringify(baseExport.output));
  assert.equal(baseExport.output.payloadBytes, basePlan.output.payloadBytes);
  assert.ok(baseExport.output.pages > full.exported.pages, 'smaller pages, more of them');
  assert.ok(baseExport.output.sourceBytes <= basePlan.output.estimatedSourceBytes);
  const seal = json(base, 'snapshots/snap-base/COMPLETE.json'), streams = seal.tables.find(table => table.key === 'public.stream');
  assert.ok(streams.pages > 5);
  const entries = ledger(base, 'source'), usage = sourceUsage(entries);
  assert.ok(entries.some(entry => entry.withheld), 'an over-cap page was withheld by the source and asked again with fewer rows');
  assert.equal(usage.unsettledReservedBytes, 0);
  assert.equal(usage.totalBytes, baseExport.output.spentSourceBytes);
  assert.ok(usage.byTable['public.stream'] > usage.byTable['public.category_art']);
  for (const name of readdirSync(join(base, 'snapshots/snap-base/pages', streams.directory))) {
    const page = json(base, `snapshots/snap-base/pages/${streams.directory}/${name}`);
    assert.ok(page.result.bytes <= 16384 && page.snapshotId === 'snap-base' && page.sourceSnapshot === seal.pins.sourceSnapshot);
  }
  assert.equal((await pg.unsafe('SELECT display_name FROM public.channel WHERE id=$1::text::uuid', [id(1000)]))[0].display_name, 'newer live source');
});

test('tampered, missing or foreign-snapshot page files and a modified manifest are detected', {skip}, async t => {
  const seal = json(base, 'snapshots/snap-base/COMPLETE.json'), channels = seal.tables.find(table => table.key === 'public.channel');
  const pagePath = work => join(work, 'snapshots/snap-base/pages', channels.directory, '000000.json');
  const args = work => ['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal'];

  const edited = copyWork(base, 'w-tamper-value'), page = JSON.parse(readFileSync(pagePath(edited), 'utf8'));
  page.result.payload[0].display_name = 'edited after export';
  writeFileSync(pagePath(edited), JSON.stringify(page));
  const first = await call(args(edited));
  assert.deepEqual([first.exitCode, first.output.table, first.output.page], [1, 'public.channel', 0]);
  assert.match(first.output.reason, /integrity or hash chain mismatch/);

  // A page that is internally consistent but belongs to another snapshot is still refused.
  const foreign = copyWork(base, 'w-tamper-foreign'), {hash: _, ...core} = JSON.parse(readFileSync(pagePath(foreign), 'utf8'));
  core.snapshotId = 'snap-other';
  writeFileSync(pagePath(foreign), JSON.stringify({...core, hash: copyHash(core)}));
  assert.match((await call(args(foreign))).output.reason, /integrity or hash chain mismatch/);

  const missing = copyWork(base, 'w-tamper-missing');
  unlinkSync(join(missing, 'snapshots/snap-base/pages', channels.directory, String(channels.pages - 1).padStart(6, '0') + '.json'));
  assert.match((await call(args(missing))).output.reason, /page files do not match the seal/);

  const sealed = copyWork(base, 'w-tamper-seal'), changed = json(sealed, 'snapshots/snap-base/COMPLETE.json');
  changed.totals.rows += 1;
  writeFileSync(join(sealed, 'snapshots/snap-base/COMPLETE.json'), JSON.stringify(changed));
  assert.match((await call(args(sealed))).output.reason, /export seal integrity mismatch/);
  const streams = seal.tables.find(table => table.key === 'public.stream'), streamPage = (work, i) => join(work, 'snapshots/snap-base/pages', streams.directory, String(i).padStart(6, '0') + '.json');
  const extra = copyWork(base, 'w-tamper-extra');
  writeFileSync(join(extra, 'snapshots/snap-base/pages', streams.directory, '999999.json'), readFileSync(streamPage(extra, 0)), {mode: 0o600});
  assert.match((await call(args(extra))).output.reason, /page files do not match the seal/);
  const swapped = copyWork(base, 'w-tamper-swapped'), pageOne = readFileSync(streamPage(swapped, 1)), pageTwo = readFileSync(streamPage(swapped, 2));
  writeFileSync(streamPage(swapped, 1), pageTwo); writeFileSync(streamPage(swapped, 2), pageOne);
  const reordered = await call(args(swapped));
  assert.deepEqual([reordered.output.table, reordered.output.page], ['public.stream', 1]);
  assert.match(reordered.output.reason, /integrity or hash chain mismatch/);
  for (const work of [edited, foreign, missing, sealed, extra, swapped]) assert.equal(existsSync(join(work, 'manifest')), false);

  // After a manifest exists, its page index is proven too while pages stream into the import.
  const indexed = copyWork(base, 'w-tamper-index');
  assert.equal((await call(args(indexed))).exitCode, 0);
  const index = join(indexed, 'manifest/snap-base/references', streams.directory + '.jsonl'), lines = readFileSync(index, 'utf8').split('\n');
  const edit = JSON.parse(lines[1]); edit.rows += 1; lines[1] = JSON.stringify(edit);
  writeFileSync(index, lines.join('\n'));
  const local = await target(), inject = {target: {db: local.db}};
  assert.equal((await call(['schema', '--work-dir', indexed, '--allow-incomplete-for-rehearsal', '--apply-rehearsal'], {inject})).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', indexed], {inject})).exitCode, 0);
  const refused = await call(['import', '--work-dir', indexed], {inject});
  assert.deepEqual([refused.exitCode, refused.output.table], [1, 'public.stream']);
  assert.match(refused.output.reason, /does not match the manifest/);
  assert.equal((await local.db.prepare('SELECT count(*) n FROM _d1_import_chunk WHERE table_name=?').bind('public.stream').first()).n, 1, 'the page before the edited reference was imported, nothing after it');
});

test('import: interruption resumes with zero repeated writes; a lost acknowledgement is reconciled by receipt; then proof, a refused second snapshot and a failed proof', {skip}, async t => {
  const work = copyWork(base, 'w-faults'), local = await target(), seen = observed(local.db), inject = {target: {db: seen.db}};
  const manifest = await call(['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal']);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  const chunks = manifest.output.chunks;
  assert.ok(chunks > 12);
  const applied = await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal'], {inject});
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.output));
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');

  // Run 1: the connection drops before the third chunk reaches the database.
  seen.state.failBefore = 3;
  const interrupted = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([interrupted.exitCode, interrupted.output.status, interrupted.output.applied], [1, 'stopped', 2]);
  assert.match(interrupted.output.reason, /outcome is unknown/);
  assert.equal(seen.state.forwarded.length, 2);
  assert.equal((await call(['status', '--work-dir', work])).output.snapshots[0].import.state, 'stopped-unknown-outcome');
  assert.match((await call(['verify', '--work-dir', work], {inject})).output.reason, /import is not complete/);

  // Run 2: two acknowledged chunks are skipped without a write; the fifth chunk commits but its acknowledgement is lost.
  Object.assign(seen.state, {attempt: 0, failBefore: null, loseAfter: 3});
  const lost = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([lost.exitCode, lost.output.status, lost.output.applied, lost.output.skipped], [1, 'stopped', 2, 2]);
  assert.equal(seen.state.forwarded.length, 5);

  // Run 3: the unknown chunk is settled by reading its receipt; it is never sent again.
  Object.assign(seen.state, {attempt: 0, loseAfter: null});
  const resumed = await call(['import', '--work-dir', work], {inject});
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.output));
  assert.deepEqual([resumed.output.status, resumed.output.skipped, resumed.output.applied, resumed.output.rows], ['imported', 5, chunks - 5, expectedRows]);
  assert.equal(seen.state.forwarded.length, chunks);
  assert.equal(new Set(seen.state.forwarded).size, chunks, 'every chunk reached the database exactly once');
  const reconciled = ledger(work, 'target').filter(entry => entry.phase === 'reconcile').map(entry => entry.status);
  assert.deepEqual(reconciled, ['receipt-absent', 'receipt-committed']);
  assert.equal(ledger(work, 'target').filter(entry => entry.phase === 'chunk' && entry.status === 'already-applied').every(entry => entry.rowsWritten === 0), true);
  assert.equal((await local.db.prepare('SELECT count(*) n FROM _d1_import_chunk').first()).n, chunks);
  assert.equal((await local.db.prepare('SELECT display_name FROM public__channel WHERE id=?').bind(id(1000)).first()).display_name, '雪 Café 0', 'the snapshot, not the newer source row');

  assert.equal((await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal', '--post-import'], {inject})).exitCode, 0);
  const verified = await call(['verify', '--work-dir', work], {inject});
  assert.equal(verified.exitCode, 0, JSON.stringify(verified.output));
  assert.equal(verified.output.applicationRows, expectedRows);

  // A lost freeze acknowledgement is not assumed either way: the same operation id is inspected, then proven and released.
  seen.state.loseOnce = 'INSERT INTO _d1_copy_freeze_history';
  let printed = transcript.length;
  const unsure = await call(['verify', '--work-dir', work], {inject});
  assert.deepEqual([unsure.exitCode, unsure.output.status, unsure.output.released], [1, 'stopped', false]);
  assert.match(unsure.output.reason, /freeze could not be confirmed/);
  await assert.rejects(local.db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run(), /copy frozen/);
  const inspected = await call(['verify', '--work-dir', work, '--operation-id', unsure.output.operationId], {inject});
  assert.deepEqual([inspected.exitCode, inspected.output.status, inspected.output.operationId], [0, 'verified', unsure.output.operationId]);
  // A lost release acknowledgement: the proof waits until the release is confirmed by inspection.
  seen.state.loseOnce = 'SELECT CASE WHEN EXISTS(SELECT 1 FROM app_copy_freeze';
  printed = transcript.length;
  const pending = await call(['verify', '--work-dir', work], {inject});
  assert.deepEqual([pending.exitCode, pending.output.status], [1, 'stopped']);
  assert.match(pending.output.reason, /release outcome is unknown/);
  assert.equal(/verified/i.test(transcript.slice(printed).join('\n')), false);
  const confirmed = await call(['verify', '--work-dir', work, '--operation-id', pending.output.operationId], {inject});
  assert.deepEqual([confirmed.exitCode, confirmed.output.status], [0, 'verified']);
  assert.equal(json(work, confirmed.output.artifact).releaseConfirmedBy, 'inspection');
  assert.match((await call(['verify', '--work-dir', work, '--operation-id', pending.output.operationId], {inject})).output.reason, /already has a recorded outcome/);
  await local.db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run();

  // A modified manifest is refused before the target is touched.
  const edited = copyWork(work, 'w-faults-manifest'), file = join(edited, 'manifest/snap-base/manifest.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"rowCount":' + expectedRows, '"rowCount":' + (expectedRows - 1)));
  // The manifest is proven before any local completion record is consulted, so the record of the earlier import does not hide the edit.
  const writes = seen.state.rowsWritten, batches = seen.state.batches;
  assert.match((await call(['import', '--work-dir', edited], {inject})).output.reason, /manifest file integrity mismatch/);

  // A second snapshot is refused on the populated target before any write.
  const second = await call(['export', '--work-dir', work, '--snapshot-id', 'snap-second', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--generation', id(22), '--max-source-bytes', '999999999']);
  assert.equal(second.exitCode, 0, JSON.stringify(second.output));
  assert.match((await call(['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal'])).output.reason, /several completed snapshots/);
  assert.equal((await call(['manifest', '--work-dir', work, '--snapshot-id', 'snap-second', '--allow-incomplete-for-rehearsal'])).exitCode, 0);
  for (const command of ['auth-seed', 'import']) {
    const refused = await call([command, '--work-dir', work, '--snapshot-id', 'snap-second'], {inject});
    assert.equal(refused.exitCode, 1);
    assert.match(refused.output.reason, /target already contains a different snapshot/);
    assert.equal(refused.output.targetSnapshotId, 'snap-base');
  }
  assert.deepEqual([seen.state.rowsWritten, seen.state.batches], [writes, batches], 'no write and no batch reached the target');
  assert.equal((await local.db.prepare('SELECT generation FROM app_auth_sync_control').first()).generation, id(21));

  // A target that no longer matches: non-zero exit, the word "verified" is never printed, and the freeze is released.
  await local.db.prepare("UPDATE public__category_art SET box_art_url='changed after import' WHERE game_key='apex'").run();
  const before = transcript.length, failed = await call(['verify', '--work-dir', work, '--snapshot-id', 'snap-base'], {inject});
  assert.deepEqual([failed.exitCode, failed.output.status, failed.output.released], [1, 'failed', true]);
  assert.match(failed.output.reason, /not proven/);
  assert.equal(/verified/i.test(transcript.slice(before).join('\n')), false);
  assert.equal(json(work, failed.output.detail).outcome, 'not-proven');
  assert.equal((await readTargetSchema(local.db)).hash, manifest.output.targetSchemaHash, 'freeze released after the failed proof');
  const state = (await call(['status', '--work-dir', work])).output.snapshots.find(s => s.snapshotId === 'snap-base');
  assert.deepEqual(state.verifications.map(v => v.state).sort(), ['not-proven', 'verified', 'verified', 'verified']);
  t.diagnostic(JSON.stringify({measured: 'in-process rehearsal, 16384-byte pages', rows: expectedRows, export: {pages: baseExport.output.pages, calls: baseExport.output.calls, sourceBytes: baseExport.output.sourceBytes, payloadBytes: baseExport.output.payloadBytes}, chunks, import: {rowsRead: resumed.output.rowsRead, rowsWritten: resumed.output.rowsWritten, sizeAfter: resumed.output.sizeAfter, calls: resumed.output.calls}}));
});

/** A local D1 behind the real signed handler; `remote` goes through the transport, `direct` is the operator's own access. */
async function signedTarget() {
  const namespace = 'copy-run-rehearsal', secret = 'c'.repeat(64), endpoint = 'https://copy-run.invalid/api/internal/d1';
  const handler = await tools('esbuild').build({stdin: {resolveDir: repo, contents: "import {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export default{fetch(request,env){return handleRemoteD1Request(request,env);}};"}, bundle: true, write: false, format: 'esm', platform: 'neutral', logLevel: 'silent'});
  const local = await target({script: handler.outputFiles[0].text, bindings: {D1_WORKER_ENABLED: '1', D1_WORKER_SECRET: secret, D1_WORKER_ORIGIN: 'https://copy-run.invalid', D1_WORKER_NAMESPACE: namespace}});
  const wire = {requests: 0, sentBytes: 0, receivedBytes: 0, maxStatements: 0, maxRequestBytes: 0, maxResponseBytes: 0, rejected: 0};
  const fetcher = async (input, init) => {
    wire.requests++; wire.sentBytes += Buffer.byteLength(init.body); wire.maxRequestBytes = Math.max(wire.maxRequestBytes, Buffer.byteLength(init.body));
    wire.maxStatements = Math.max(wire.maxStatements, JSON.parse(init.body).statements.length);
    assert.match(init.headers['x-d1-signature'], /^[a-f0-9]{64}$/);
    const response = await local.miniflare.dispatchFetch(input, {method: init.method, headers: init.headers, body: init.body});
    const body = await response.text();
    wire.receivedBytes += Buffer.byteLength(body); wire.maxResponseBytes = Math.max(wire.maxResponseBytes, Buffer.byteLength(body));
    if (response.status !== 200) wire.rejected++;
    return new Response(body, {status: response.status, headers: {'content-type': response.headers.get('content-type')}});
  };
  const {createRemoteD1} = await loadRuntime();
  return {local, wire, endpoint, namespace, fetcher, createRemoteD1, remote: {target: {db: createRemoteD1({url: endpoint, namespace, secret, fetch: fetcher}), transport: 'remote'}}, direct: {target: {db: local.db}}};
}
const applyFiles = async (directory, db) => { for (const name of readdirSync(directory).filter(n => n.endsWith('.sql')).sort()) for (const sql of parseSchemaFile(readFileSync(join(directory, name), 'utf8'))) await db.prepare(sql).run(); };

test('import through the signed remote transport against the local remote handler', {skip}, async t => {
  const work = copyWork(base, 'w-remote'), {local, wire, endpoint, namespace, fetcher, createRemoteD1, remote, direct} = await signedTarget();
  // An unsigned or wrongly signed request is refused by the handler itself.
  const forged = createRemoteD1({url: endpoint, namespace, secret: 'd'.repeat(64), fetch: fetcher});
  await assert.rejects(forged.prepare('SELECT 1').all(), /do not automatically retry/);
  assert.equal(wire.rejected, 1);

  // The transport refuses DDL: the operator applies the schema; this tool never sends it.
  assert.match((await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal'], {inject: remote})).output.reason, /only to a local rehearsal database/);
  const applied = await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal'], {inject: direct});
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.output));
  const manifest = await call(['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--schema-from', 'target'], {inject: remote});
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  assert.equal(manifest.output.schemaSource, 'target');
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: remote})).output.status, 'seeded');
  const before = wire.requests, imported = await call(['import', '--work-dir', work], {inject: remote});
  assert.equal(imported.exitCode, 0, JSON.stringify(imported.output));
  assert.deepEqual([imported.output.status, imported.output.applied, imported.output.rows, imported.output.phase], ['imported', manifest.output.chunks, expectedRows, 'identity-ready']);
  assert.ok(wire.maxStatements <= 100 && wire.maxRequestBytes <= 4 * 1024 * 1024);
  assert.equal(wire.rejected, 1, 'every tool request was accepted by the signed handler');
  assert.equal((await local.db.prepare('SELECT count(*) n FROM public__stream').first()).n, 120);
  // Out of band, as the operator does after the import: the post-import triggers.
  await applyFiles(join(work, 'schema/post-import'), local.db);

  // The freeze is DDL, which the transport refuses by design: it is emitted as SQL files for the operator.
  const importRequests = wire.requests - before, sent = wire.requests;
  assert.match((await call(['verify', '--work-dir', work], {inject: remote})).output.reason, /no emitted freeze/);
  assert.equal((await call(['freeze', '--work-dir', work], {inject: remote})).exitCode, 2, 'freeze only ever emits files');
  assert.equal(wire.requests, sent, 'refused before any request');
  const frozen = await call(['freeze', '--work-dir', work, '--emit-sql']);
  assert.equal(frozen.exitCode, 0, JSON.stringify(frozen.output));
  const operation = frozen.output.operationId, freezeFiles = readdirSync(join(work, 'freeze', operation)).filter(name => name.endsWith('.sql'));
  assert.equal(freezeFiles.length, frozen.output.files);
  assert.ok(freezeFiles.every(name => statSync(join(work, 'freeze', operation, name)).size < 100 * 1024), 'every file is under 100 KB');
  // Before the files are applied, verification refuses: the freeze is absent.
  const absent = await call(['verify', '--work-dir', work], {inject: remote});
  assert.deepEqual([absent.exitCode, absent.output.status], [1, 'stopped']);
  assert.match(absent.output.reason, /not installed/);
  // Out of band, as the provider CLI would: each statement of each file in order.
  await applyFiles(join(work, 'freeze', operation), local.db);
  await assert.rejects(local.db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run(), /copy frozen/);
  const proofStart = wire.requests, maxBefore = {statements: wire.maxStatements, bytes: wire.maxRequestBytes};
  wire.maxStatements = 0; wire.maxRequestBytes = 0;
  const verified = await call(['verify', '--work-dir', work], {inject: remote});
  assert.equal(verified.exitCode, 0, JSON.stringify(verified.output));
  assert.deepEqual([verified.output.status, verified.output.verification, verified.output.operationId, verified.output.released, verified.output.releaseBy, verified.output.applicationRows], ['verified', 'application-copy-verified', operation, false, 'operator', expectedRows]);
  assert.ok(wire.maxStatements <= 100 && wire.maxRequestBytes <= 1024 * 1024, 'proof requests stay within 100 statements and 1 MiB');
  const proofRequests = wire.requests - proofStart, proofLimits = {statements: wire.maxStatements, bytes: wire.maxRequestBytes};
  wire.maxStatements = Math.max(wire.maxStatements, maxBefore.statements); wire.maxRequestBytes = Math.max(wire.maxRequestBytes, maxBefore.bytes);
  assert.match((await call(['verify', '--work-dir', work, '--operation-id', operation], {inject: remote})).output.reason, /already has a recorded outcome/);
  // Release is again an operator file; status confirms it read-only through the transport.
  assert.equal((await call(['release', '--work-dir', work, '--emit-sql'])).exitCode, 2, 'a release names its operation');
  const release = await call(['release', '--work-dir', work, '--emit-sql', '--operation-id', operation]);
  assert.equal(release.exitCode, 0, JSON.stringify(release.output));
  const pendingState = await call(['status', '--work-dir', work, '--check-target'], {inject: remote});
  assert.deepEqual(pendingState.output.target.snapshots[0].operations.map(o => o.freeze), ['frozen']);
  await applyFiles(join(work, 'release', operation), local.db);
  const confirmed = await call(['status', '--work-dir', work, '--check-target'], {inject: remote});
  assert.equal(confirmed.exitCode, 0, JSON.stringify(confirmed.output));
  assert.deepEqual(confirmed.output.target.snapshots[0].operations, [{operationId: operation, freeze: 'released'}]);
  assert.equal(confirmed.output.target.rowsWritten, 0);
  assert.equal(confirmed.output.snapshots[0].verifications[0].release, 'confirmed-released');
  assert.equal(existsSync(join(work, 'release', operation, 'confirmed.json')), true);
  await local.db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run();

  // A freeze released while the proof runs: the proof fails and never prints "verified".
  const second = (await call(['freeze', '--work-dir', work, '--emit-sql'])).output.operationId;
  await applyFiles(join(work, 'freeze', second), local.db);
  assert.equal((await call(['release', '--work-dir', work, '--emit-sql', '--operation-id', second])).exitCode, 0);
  let batches = 0;
  const releasing = {prepare: sql => remote.target.db.prepare(sql), batch: async statements => { const result = await remote.target.db.batch(statements); if (++batches === 2) await applyFiles(join(work, 'release', second), local.db); return result; }};
  const printed = transcript.length, midway = await call(['verify', '--work-dir', work, '--operation-id', second], {inject: {target: {db: releasing, transport: 'remote'}}});
  assert.deepEqual([midway.exitCode, midway.output.status], [1, 'failed']);
  assert.match(midway.output.reason, /released or changed during verification/);
  assert.equal(/verified/i.test(transcript.slice(printed).join('\n')), false);
  // A binding target still freezes and releases by itself.
  const bound = await call(['verify', '--work-dir', work], {inject: direct});
  assert.equal(bound.exitCode, 0, JSON.stringify(bound.output));
  assert.deepEqual([bound.output.released, bound.output.releaseBy], [true, 'tool']);
  t.diagnostic(JSON.stringify({measured: 'freeze and proof over the signed transport, full rehearsal schema', freezeFiles: frozen.output.files, freezeStatements: frozen.output.statements, largestFreezeFileBytes: frozen.output.largestFileBytes, releaseFiles: release.output.files, largestReleaseFileBytes: release.output.largestFileBytes, proofRequests, proofMaxStatements: proofLimits.statements, proofMaxRequestBytes: proofLimits.bytes, proofRowsRead: verified.output.proofRowsRead, proofStatements: verified.output.statements, pagesVerified: verified.output.pagesVerified}));
  t.diagnostic(JSON.stringify({measured: 'import over the signed transport, 16384-byte pages', rows: expectedRows, chunks: manifest.output.chunks, importRequests, totalRequests: wire.requests, sentBytes: wire.sentBytes, receivedBytes: wire.receivedBytes, maxStatementsPerBatch: wire.maxStatements, maxRequestBytes: wire.maxRequestBytes, rowsRead: imported.output.rowsRead, rowsWritten: imported.output.rowsWritten, sizeAfter: imported.output.sizeAfter}));
});

test('a completed import is confirmed on the target: a replacement database is imported in full from the same export; a confirming target is not copied again', {skip}, async t => {
  // Failure mode recorded before the fix (review round 1, #6): the local import-complete marker
  // returned "already-imported" before the manifest, the target schema, the target's import identity
  // or its receipts were read, so "Discard and restart" onto an empty replacement database (schema,
  // auth-seed, import of the same sealed export) copied no row and still reported success.
  // Expected: the marker is only a hint. A target that confirms it (import identity, open identity
  // gate, every table's receipt count and head chunk hash) is not written; any other target is
  // imported for real, resumably, and never re-sends a chunk whose outcome is unknown.
  const work = copyWork(base, 'w-restart'), first = await target(), seen = observed(first.db), inject = {target: {db: seen.db}};
  assert.equal((await call(['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal'])).exitCode, 0);
  const chunks = json(work, 'manifest/snap-base/summary.json').chunks, snapshot = () => call(['status', '--work-dir', work]).then(r => r.output.snapshots.find(s => s.snapshotId === 'snap-base'));
  assert.equal((await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal'], {inject})).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  const imported = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([imported.exitCode, imported.output.status, imported.output.applied, imported.output.rows], [0, 'imported', chunks, expectedRows]);
  // The target confirms the import: nothing is written, no batch is sent.
  const batches = seen.state.batches, writes = seen.state.rowsWritten;
  const confirmed = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([confirmed.exitCode, confirmed.output.status, confirmed.output.applied], [0, 'already-imported', 0], JSON.stringify(confirmed.output));
  assert.deepEqual([seen.state.batches, seen.state.rowsWritten], [batches, writes]);
  // This target is proven; the proof belongs to this target attempt.
  assert.equal((await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal', '--post-import'], {inject})).exitCode, 0);
  assert.equal((await call(['verify', '--work-dir', work], {inject})).exitCode, 0);
  assert.deepEqual([(await snapshot()).verification, (await snapshot()).verifications.map(v => [v.state, v.targetAttempt])], ['verified', [['verified', 1]]]);

  // Discard and restart: an empty replacement database, the emitted schema applied by the operator, auth-seed, import.
  const replacement = await target(), fresh = observed(replacement.db), freshInject = {target: {db: fresh.db}};
  await applyFiles(join(work, 'schema'), replacement.db);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: freshInject})).output.status, 'seeded');
  const restarted = await call(['import', '--work-dir', work], {inject: freshInject});
  assert.equal(restarted.exitCode, 0, JSON.stringify(restarted.output));
  assert.deepEqual([restarted.output.status, restarted.output.applied, restarted.output.skipped, restarted.output.rows], ['imported', chunks, 0, expectedRows]);
  assert.deepEqual([fresh.state.forwarded.length, new Set(fresh.state.forwarded).size], [chunks, chunks], 'every chunk was written to the replacement once');
  assert.equal((await replacement.db.prepare('SELECT count(*) n FROM public__stream').first()).n, 120);
  assert.deepEqual([(await snapshot()).import.state, (await snapshot()).import.chunksAcknowledged], ['complete', chunks]);
  // Failure mode (review finding, older than this change): status said "verified" for the snapshot although the only proof
  // was of the discarded database. Expected: a proof counts for the target attempt it ran on; an earlier one is labelled.
  const replaced = await snapshot();
  assert.deepEqual([replaced.verification, replaced.import.targetAttempt, replaced.verifications.map(v => [v.state, v.targetAttempt, v.earlierTarget ?? false])], ['not-run', 2, [['verified', 1, true]]]);
  await applyFiles(join(work, 'schema/post-import'), replacement.db);
  const verified = await call(['verify', '--work-dir', work], {inject: freshInject});
  assert.equal(verified.exitCode, 0, JSON.stringify(verified.output));
  assert.deepEqual([verified.output.status, verified.output.applicationRows, verified.output.released], ['verified', expectedRows, true]);
  assert.deepEqual([(await snapshot()).verification, (await snapshot()).verifications.map(v => [v.state, v.targetAttempt, v.earlierTarget ?? false]).sort()], ['verified', [['verified', 1, true], ['verified', 2, false]]]);
  const settled = fresh.state.batches;
  assert.equal((await call(['import', '--work-dir', work], {inject: freshInject})).output.status, 'already-imported');
  assert.equal(fresh.state.batches, settled);

  // A second replacement whose import stops with an unknown outcome is not complete; the rerun settles that chunk by its receipt on this database.
  const third = await target(), partial = observed(third.db), partialInject = {target: {db: partial.db}};
  await applyFiles(join(work, 'schema'), third.db);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: partialInject})).output.status, 'seeded');
  partial.state.loseAfter = 2;
  const stopped = await call(['import', '--work-dir', work], {inject: partialInject});
  assert.deepEqual([stopped.exitCode, stopped.output.status, stopped.output.applied], [1, 'stopped', 1]);
  assert.deepEqual([(await snapshot()).import.state, (await snapshot()).import.chunksAcknowledged], ['stopped-unknown-outcome', 1]);
  assert.match((await call(['verify', '--work-dir', work], {inject: partialInject})).output.reason, /import is not complete/);
  assert.match((await call(['freeze', '--work-dir', work, '--emit-sql'])).output.reason, /import is not complete/);
  Object.assign(partial.state, {attempt: 0, loseAfter: null});
  const resumed = await call(['import', '--work-dir', work], {inject: partialInject});
  assert.deepEqual([resumed.exitCode, resumed.output.status, resumed.output.skipped, resumed.output.applied], [0, 'imported', 2, chunks - 2], JSON.stringify(resumed.output));
  assert.deepEqual([partial.state.forwarded.length, new Set(partial.state.forwarded).size], [chunks, chunks], 'the unknown chunk was settled by receipt, never sent twice');
  assert.deepEqual(ledger(work, 'target').filter(entry => entry.phase === 'reconcile').map(entry => entry.status), ['receipt-committed']);
  assert.deepEqual([(await snapshot()).import.state, (await snapshot()).import.chunksAcknowledged], ['complete', chunks]);
});

test('an inline JSON row of about 780 KB is exported, imported and proven through the signed transport', {skip}, async t => {
  // The real source holds an inline subtitle track of about 585 KB of JSON: one page, one chunk, one proof slice each.
  await pg.unsafe(`INSERT INTO public.subtitle_track(platform,platform_video_id,target_lang,source_lang,model,cues) SELECT 'youtube','inline-large','zh-Hant','ja','model-a',(SELECT jsonb_agg(jsonb_build_object('start',c*1000,'end',c*1000+900,'text','字幕 テキスト '||md5(c::text))) FROM generate_series(1,7800) c)`);
  const work = join(root, 'w-remote-large');
  let plan, exported;
  try {
    assert.equal((await call(['plan', '--rehearsal', '--work-dir', join(root, 'w-remote-large-small-pages')])).output.code, 'oversized-row', 'the default page cannot hold it');
    plan = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '1048576']);
    assert.equal(plan.exitCode, 0, JSON.stringify(plan.output));
    exported = await call(['export', '--work-dir', work, '--snapshot-id', 'snap-large-row', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(plan.output.requiredBudgetBytes)]);
    assert.equal(exported.exitCode, 0, JSON.stringify(exported.output));
  } finally { await pg.unsafe("DELETE FROM public.subtitle_track WHERE platform_video_id='inline-large'"); }
  const largest = plan.output.payloadBytes;
  const {local, wire, remote, direct} = await signedTarget();
  assert.equal((await call(['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal'], {inject: direct})).exitCode, 0);
  assert.equal((await call(['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal'])).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: remote})).exitCode, 0);
  const imported = await call(['import', '--work-dir', work], {inject: remote});
  assert.equal(imported.exitCode, 0, JSON.stringify(imported.output));
  const stored = await local.db.prepare("SELECT length(CAST(cues AS BLOB)) n FROM public__subtitle_track WHERE platform_video_id='inline-large'").first();
  assert.ok(stored.n > 700000, 'the whole value arrived: ' + stored.n);
  const importMax = {request: wire.maxRequestBytes, response: wire.maxResponseBytes};
  await applyFiles(join(work, 'schema/post-import'), local.db);
  const frozen = (await call(['freeze', '--work-dir', work, '--emit-sql'])).output;
  await applyFiles(join(work, 'freeze', frozen.operationId), local.db);
  wire.maxRequestBytes = 0; wire.maxResponseBytes = 0; wire.maxStatements = 0;
  const verified = await call(['verify', '--work-dir', work], {inject: remote});
  assert.equal(verified.exitCode, 0, JSON.stringify(verified.output));
  assert.ok(wire.maxRequestBytes <= 1024 * 1024 && wire.maxStatements <= 100 && wire.maxResponseBytes < 4 * 1024 * 1024);
  await call(['release', '--work-dir', work, '--emit-sql', '--operation-id', frozen.operationId]);
  await applyFiles(join(work, 'release', frozen.operationId), local.db);
  t.diagnostic(JSON.stringify({measured: 'one ~780 KB inline JSON row over the signed transport', payloadBytes: largest, storedBytes: stored.n, importMaxRequestBytes: importMax.request, verifyMaxRequestBytes: wire.maxRequestBytes, verifyMaxResponseBytes: wire.maxResponseBytes, verifyStatements: verified.output.statements, proofCalls: verified.output.proofCalls}));
});

test('byte budget: the export stops before exceeding it, fails the snapshot directory and requires a new snapshot id', {skip}, async t => {
  const work = join(root, 'w-budget');
  const plan = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '8192']);
  assert.equal(plan.exitCode, 0, JSON.stringify(plan.output));
  const budget = plan.output.requiredBudgetBytes;
  // The source grows after the plan was admitted.
  await pg.unsafe(`INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,description,status) SELECT ('00000000-0000-4000-8000-'||lpad((500000+g)::text,12,'0'))::uuid,$1::text::uuid,'youtube','grown-'||g,'grown',repeat('${ROW} grown ',150),'ended' FROM generate_series(1,300) g`, [id(1001)]);
  const stopped = await call(['export', '--work-dir', work, '--snapshot-id', 'snap-budget', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(budget)]);
  await pg.unsafe("DELETE FROM public.stream WHERE platform_video_id LIKE 'grown-%'");
  assert.deepEqual([stopped.exitCode, stopped.output.status, stopped.output.snapshotState, stopped.output.table], [1, 'stopped', 'failed', 'public.stream']);
  assert.match(stopped.output.reason, /byte budget reached; the call was not sent/);
  const usage = sourceUsage(ledger(work, 'source'));
  assert.ok(usage.totalBytes <= budget, `${usage.totalBytes} <= ${budget}`);
  assert.equal(usage.unsettledReservedBytes, 0);
  assert.equal(stopped.output.spentSourceBytes, usage.totalBytes);
  assert.equal(existsSync(join(work, 'snapshots/snap-budget/FAILED.json')), true);
  assert.equal(existsSync(join(work, 'snapshots/snap-budget/COMPLETE.json')), false);
  assert.match((await call(['export', '--work-dir', work, '--snapshot-id', 'snap-budget', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', '999999999'])).output.reason, /snapshot id was already used/);
  assert.match((await call(['manifest', '--work-dir', work, '--snapshot-id', 'snap-budget', '--allow-incomplete-for-rehearsal'])).output.reason, /not a completed export/);
  const state = (await call(['status', '--work-dir', work])).output;
  assert.equal(state.snapshots[0].state, 'failed');
  assert.ok(state.snapshots[0].export.pages > 0 && state.snapshots[0].export.pages < plan.output.plannedPages);
  // What the failed attempt cost stays charged: the same budget no longer admits a new snapshot.
  assert.match((await call(['export', '--work-dir', work, '--snapshot-id', 'snap-budget-2', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(budget)])).output.reason, /does not fit within the source byte budget/);
});

test('an oversized row stops the plan, or the export with the table named and the key kept private', {skip}, async t => {
  const work = join(root, 'w-oversized'), key = id(777777);
  const insert = () => pg.unsafe(`INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,description,status) VALUES($1::text::uuid,$2::text::uuid,'youtube','oversized','oversized',repeat('${ROW} 大きい ',1200),'ended')`, [key, id(1001)]);
  await insert();
  const refused = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '8192']);
  assert.deepEqual([refused.exitCode, refused.output.code, refused.output.oversizedTables], [1, 'oversized-row', ['public.stream']]);
  assert.ok(refused.output.largestRowBytes > 8192);
  await pg.unsafe('DELETE FROM public.stream WHERE id=$1::text::uuid', [key]);
  const plan = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '8192']);
  assert.equal(plan.exitCode, 0, JSON.stringify(plan.output));
  await insert();
  const before = transcript.length, stopped = await call(['export', '--work-dir', work, '--snapshot-id', 'snap-oversized', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', '999999999']);
  await pg.unsafe('DELETE FROM public.stream WHERE id=$1::text::uuid', [key]);
  assert.deepEqual([stopped.exitCode, stopped.output.status, stopped.output.table, stopped.output.snapshotState], [1, 'failed', 'public.stream', 'failed']);
  assert.match(stopped.output.reason, /oversized row/);
  assert.ok(stopped.output.rowBytes > 8192);
  const failure = json(work, stopped.output.detail);
  assert.deepEqual(failure.private.primaryKey, [key]);
  assert.equal(stopped.output.keySha256, copyHash([key]));
  assert.equal(transcript.slice(before).join('\n').includes(key), false, 'the key is named only in the private directory');
});

test('a timestamp the text wire cannot carry stops the plan and the export, naming table and column, instead of being copied as a different value', {skip}, async t => {
  const work = join(root, 'w-values'), set = value => pg.unsafe(`UPDATE public.channel SET media_refreshed_at=${value} WHERE id=$1::text::uuid`, [id(1005)]);
  await set("'infinity'");
  const refused = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '16384']);
  const table = contract.tables.find(x => x.key === 'public.channel'), query = createExportQuery(contract, 'public.channel', {after: [id(1004)], limit: 1});
  const infinite = (await pg.unsafe(query.sql, query.params))[0].payload[0];
  await set("'0044-03-15 12:00:00+00 BC'");
  const era = (await pg.unsafe(query.sql, query.params))[0].payload[0];
  await set('NULL');
  assert.deepEqual([refused.exitCode, refused.output.code, refused.output.unrepresentableTables, refused.output.unrepresentableRows], [1, 'unrepresentable-value', ['public.channel'], 1]);
  const plan = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '16384']);
  assert.equal(plan.exitCode, 0, JSON.stringify(plan.output));
  await set("'0044-03-15 12:00:00+00 BC'");
  const stopped = await call(['export', '--work-dir', work, '--snapshot-id', 'snap-values', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', '999999999']);
  await set('NULL');
  assert.deepEqual([stopped.exitCode, stopped.output.status, stopped.output.table, stopped.output.snapshotState], [1, 'failed', 'public.channel', 'failed']);
  assert.match(stopped.output.reason, /cannot be carried exactly: Unrepresentable timestamp/);
  assert.deepEqual([stopped.output.column, stopped.output.keySha256], ['media_refreshed_at', copyHash([id(1005)])]);
  assert.deepEqual(json(work, stopped.output.detail).private.primaryKey, [id(1005)]);
  assert.equal(existsSync(join(work, 'snapshots/snap-values/pages', String(dependencyOrder(catalog).tables.indexOf('public.channel') + 1).padStart(3, '0') + '-public.channel')), false, 'no page of the affected table was written');
  assert.ok(existsSync(join(work, 'snapshots/snap-values/pages', '001-cursor_review.config')));

  // The source projection itself refuses rather than alters: an explicit marker, never NULL or another year.
  assert.equal(infinite.id, id(1005));
  for (const source of [infinite, era]) {
    assert.equal(source.media_refreshed_at, UNREPRESENTABLE);
    assert.throws(() => prepareChunk(contract, {snapshotId: 's', catalogHash: contract.hash, table: table.key, sequence: 0, previousHash: null, rows: [source]}),
      error => error instanceof TransferValueError && error.table === 'public.channel' && error.column === 'media_refreshed_at' && error.keySha256 === copyHash([id(1005)]));
  }
});

/*
 * Failure modes recorded before the fix (first hosted rehearsal, 2026-10-02). The schema files were
 * applied to a hosted D1 with the provider CLI exactly as the runbook says, and `auth-seed` refused:
 * "target schema does not match the manifest", 501 objects on each side, 268 differing.
 * - 266 (every STRICT table, every index) differed only by one trailing newline in the stored text.
 *   SQLite stores CREATE INDEX, and CREATE TABLE with table options, up to the terminating ";" token,
 *   and the files put a newline before it. `wrangler d1 execute --local --file` does NOT reproduce
 *   this: wrangler 4.141 cuts each statement before its ";" and trims it (splitSqlQuery), then sends
 *   one D1 batch. A hosted import lets SQLite read each statement, which the second test does with
 *   the same engine (local workerd) and, a whole file at a time, with Node's bundled SQLite.
 * - 2 were provider-internal: hosted D1 shows a table `_cf_KV`, local workerd `_cf_METADATA`.
 * The freeze files had the same terminator and a STRICT control table, so a hosted target would
 * never have shown "exactly this freeze" either.
 * Expected: applied either way, the files store exactly the pinned text; no `_cf_` object is
 * fingerprinted or counted; the copy runs to a verified, released state without `--schema-from target`.
 */
const CLI_DATABASE = 'copy-run-cli', CLI_DATABASE_ID = id(900), SCHEMA_OBJECTS = "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";
const sqlFiles = directory => readdirSync(directory).filter(name => name.endsWith('.sql')).sort().map(name => join(directory, name));
const internalObject = entry => entry.name.startsWith('_cf_') || entry.tbl_name.startsWith('_cf_');
/** What a target shows, read without the tool: every object that is not SQLite's own, provider-internal ones included. */
const shownSchema = async db => (await db.prepare(SCHEMA_OBJECTS).all()).results;
/** Application objects whose stored definition differs from the pinned one, and how many of them only by a trailing newline. */
function schemaDifference(pinned, shown) {
  const key = entry => entry.type + ':' + entry.name, index = list => new Map(list.filter(entry => !internalObject(entry)).map(entry => [key(entry), entry])), expected = index(pinned), seen = index(shown);
  const differing = [...new Set([...expected.keys(), ...seen.keys()])].filter(name => copyHash(expected.get(name) ?? null) !== copyHash(seen.get(name) ?? null)).sort();
  return {objects: seen.size, pinned: expected.size, differing: differing.length, trailingNewlineOnly: differing.filter(name => expected.has(name) && seen.get(name)?.sql === expected.get(name).sql + '\n').length, first: differing.slice(0, 3)};
}
const describeDifference = d => `${d.differing} of ${d.objects} application objects differ from the pinned schema, ${d.trailingNewlineOnly} of them only by a trailing newline (first: ${d.first.join(', ') || 'none'})`;
/**
 * The operator's path over the shared export: manifest (expected schema), emitted schema files, auth-seed,
 * import, emitted freeze files, proof, emitted release files, read-only confirmation. `apply(files)` is how
 * the operator applies emitted files; `open()` hands the tool its target. The tool applies no DDL here.
 */
async function operatorCopy(t, work, {apply, open, afterSchema, measured}) {
  const manifest = await call(['manifest', '--work-dir', work]);
  assert.deepEqual([manifest.exitCode, manifest.output.schemaSource], [0, 'expected'], JSON.stringify(manifest.output));
  const emitted = await call(['schema', '--work-dir', work]);
  assert.deepEqual([emitted.exitCode, emitted.output.status, emitted.output.appliedToRehearsal], [0, 'emitted', false], JSON.stringify(emitted.output));
  // The manifest pins the final schema; before the import the target holds it without the post-import triggers.
  const document = json(work, 'manifest/snap-base/manifest.json'), pinned = document.targetSchema, waiting = new Set(document.deferredTriggers);
  const pinnedForImport = pinned.filter(entry => !(entry.type === 'trigger' && waiting.has(entry.name)));
  const withTarget = async use => { const opened = await open(); try { return await use({target: {db: opened.db}}, opened.db); } finally { await opened.close?.(); } };
  await apply(sqlFiles(join(work, 'schema')));
  await afterSchema?.(pinnedForImport, pinned);
  const stored = await withTarget(async (inject, db) => schemaDifference(pinnedForImport, await shownSchema(db)));
  t.diagnostic(JSON.stringify({measured, schemaFiles: emitted.output.files, postImportFiles: emitted.output.postImportFiles, statements: emitted.output.statements, ...stored}));
  assert.deepEqual([stored.differing, stored.objects], [0, stored.pinned], describeDifference(stored));
  const proven = await operatorProof(work, {apply, withTarget, manifest: manifest.output});
  assert.deepEqual(schemaDifference(pinned, proven.shown).differing, 0, 'after the release the target shows the pinned final schema');
  return {...proven, manifest: manifest.output, pinned, files: {schema: emitted.output.files, postImport: emitted.output.postImportFiles, ...proven.files}};
}
/** From a target that holds the pinned schema: auth-seed, import, operator-applied freeze, proof, operator-applied release, read-only confirmation. */
async function operatorProof(work, {apply, withTarget, manifest}) {
  await withTarget(async inject => {
    const seeded = await call(['auth-seed', '--work-dir', work], {inject});
    assert.deepEqual([seeded.exitCode, seeded.output.status], [0, 'seeded'], JSON.stringify(seeded.output));
    const imported = await call(['import', '--work-dir', work], {inject});
    assert.deepEqual([imported.exitCode, imported.output.status, imported.output.rows], [0, 'imported', expectedRows], JSON.stringify(imported.output));
  });
  // After the import, the operator applies the runtime triggers that had to wait, then the freeze.
  await apply(sqlFiles(join(work, 'schema/post-import')));
  const frozen = await call(['freeze', '--work-dir', work, '--emit-sql']);
  assert.equal(frozen.exitCode, 0, JSON.stringify(frozen.output));
  const operation = frozen.output.operationId;
  await apply(sqlFiles(join(work, 'freeze', operation)));
  await withTarget(async (inject, db) => {
    await assert.rejects(db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run(), /copy frozen/);
    const verified = await call(['verify', '--work-dir', work, '--operation-id', operation], {inject});
    assert.deepEqual([verified.exitCode, verified.output.status, verified.output.verification, verified.output.releaseBy, verified.output.applicationRows], [0, 'verified', 'application-copy-verified', 'operator', expectedRows], JSON.stringify(verified.output));
  });
  const release = await call(['release', '--work-dir', work, '--emit-sql', '--operation-id', operation]);
  assert.equal(release.exitCode, 0, JSON.stringify(release.output));
  await apply(sqlFiles(join(work, 'release', operation)));
  return withTarget(async (inject, db) => {
    const confirmed = await call(['status', '--work-dir', work, '--check-target'], {inject});
    assert.equal(confirmed.exitCode, 0, JSON.stringify(confirmed.output));
    assert.deepEqual(confirmed.output.target.snapshots[0].operations, [{operationId: operation, freeze: 'released'}]);
    assert.equal((await readTargetSchema(db)).hash, manifest.targetSchemaHash, 'released to the pinned baseline');
    await db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run();
    return {shown: await shownSchema(db), files: {freeze: frozen.output.files, release: release.output.files}};
  });
}
/** As a hosted import reads a file: each statement exactly as the file holds it, terminator included; SQLite decides where it ends and nothing is trimmed before the ";". */
const applyFileText = async (db, files) => { for (const file of files) for (const piece of readFileSync(file, 'utf8').split('-- copy-run:end-statement\n')) if (piece.trim()) await db.prepare(piece.trimEnd()).run(); };

test('the emitted schema, freeze and release files applied with the provider CLI (wrangler d1 execute --local --file) give what the manifest pins, beside a hosted internal table', {skip, timeout: 900000}, async t => {
  const work = copyWork(base, 'w-cli'), dir = join(root, 'cli'), persist = join(dir, 'state'), config = join(dir, 'wrangler.json');
  mkdirSync(join(dir, 'home'), {recursive: true});
  // A minimal configuration with one D1 binding; nothing of the application's configuration or environment is read.
  writeFileSync(config, JSON.stringify({name: 'copy-run-cli', compatibility_date: '2026-09-01', d1_databases: [{binding: 'TARGET', database_name: CLI_DATABASE, database_id: CLI_DATABASE_ID}]}));
  const wrangler = join(dirname(createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('wrangler/package.json')), 'bin/wrangler.js');
  let executed = 0;
  // Local only: no account, token or network is involved, and the environment carries none.
  const execute = file => spawnSync(process.execPath, [wrangler, 'd1', 'execute', CLI_DATABASE, '--local', '--persist-to', persist, '--config', config, '--file', file, '--yes', '--json'],
    {encoding: 'utf8', cwd: dir, timeout: 180000, env: {PATH: process.env.PATH, HOME: join(dir, 'home'), NODE_ENV: 'test', CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', WRANGLER_LOG_PATH: join(dir, 'logs')}});
  const apply = async files => {
    for (const file of files) {
      const r = execute(file);
      assert.equal(r.status, 0, 'wrangler d1 execute --local --file failed: ' + (r.stderr || r.stdout).slice(0, 2000));
      executed++;
    }
  };
  const open = async () => {
    const {Miniflare, convertV4MiniflareOptions} = tools('miniflare');
    const options = convertV4MiniflareOptions({cf: false, workers: [{name: 'copy-run-cli', modules: true, script: 'export default{fetch(){return new Response("offline")}}', compatibilityDate: '2026-09-01', d1Databases: {TARGET: CLI_DATABASE_ID}}]});
    const miniflare = new Miniflare({...options, telemetry: {enabled: false}, resourcePersistencePath: join(persist, 'v3')});
    return {db: await miniflare.getD1Database('TARGET'), close: () => miniflare.dispose()};
  };
  // Hosted D1 shows an internal table `_cf_KV` beside the application's objects. D1 refuses that name through its
  // API, so the table is added to the local database file directly, between two CLI runs. The stored-text
  // comparison that follows looks at application objects only, so it still shows what the CLI alone stored.
  const afterSchema = async () => {
    // External review round 1, finding 3c: the post-import file applied before the import. Its first statement is a gate
    // that fails on a target without a completed import; the CLI applies a file as one batch, so nothing of it stays
    // (the comparison that follows this hook proves the target still shows exactly the import-time schema).
    const early = execute(sqlFiles(join(work, 'schema/post-import'))[0]);
    assert.notEqual(early.status, 0, 'the post-import file was accepted before the import');
    assert.match(early.stderr + early.stdout, /malformed JSON/i);
    const {DatabaseSync} = await import('node:sqlite'), directory = join(persist, 'v3/d1/miniflare-D1DatabaseObject'), names = readdirSync(directory).filter(name => /^[a-f0-9]{64}\.sqlite$/.test(name));
    assert.equal(names.length, 1, 'one local database file');
    const database = new DatabaseSync(join(directory, names[0]));
    try { database.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID'); } finally { database.close(); }
  };
  const done = await operatorCopy(t, work, {apply, open, afterSchema, measured: 'schema files applied with wrangler d1 execute --local --file'});
  assert.deepEqual(done.shown.filter(internalObject).map(entry => entry.name), ['_cf_KV', '_cf_METADATA'], 'the target shows the hosted and the local internal table');
  assert.deepEqual(done.pinned.filter(internalObject).map(entry => entry.name), [], 'the manifest pins neither');
  assert.equal(executed, done.files.schema + done.files.postImport + done.files.freeze + done.files.release, 'every emitted file was applied by the CLI, once');
  t.diagnostic(JSON.stringify({measured: 'operator files applied with wrangler ' + JSON.parse(readFileSync(join(dirname(wrangler), '../package.json'), 'utf8')).version + ' d1 execute --local --file', cliRuns: executed, ...done.files}));
});

test('the emitted files read by SQLite itself, as a hosted import reads them, store exactly the text the manifest pins', {skip, timeout: 600000}, async t => {
  const work = copyWork(base, 'w-filetext'), local = await target();
  const apply = files => applyFileText(local.db, files);
  let whole = null;
  // The same bytes, a whole file at a time, through SQLite's own multi-statement reader (Node's bundled SQLite):
  // schema/ against the import-time schema, then schema/post-import/ against the final one.
  const afterSchema = async (pinnedForImport, pinned) => {
    let sqlite;
    try { sqlite = await import('node:sqlite'); } catch { t.diagnostic('node:sqlite is unavailable: the whole-file check was skipped'); return; }
    const memory = new sqlite.DatabaseSync(':memory:'), shown = () => memory.prepare(SCHEMA_OBJECTS).all().map(row => ({...row}));
    try {
      for (const file of sqlFiles(join(work, 'schema'))) memory.exec(readFileSync(file, 'utf8'));
      whole = schemaDifference(pinnedForImport, shown());
      // The post-import file's gate needs a completed import, which this bare database has not: only its triggers are executed here.
      for (const file of sqlFiles(join(work, 'schema/post-import'))) for (const sql of parseSchemaFile(readFileSync(file, 'utf8')).filter(statement => statement.startsWith('CREATE TRIGGER '))) memory.exec(sql);
      const final = schemaDifference(pinned, shown());
      whole = {...whole, finalObjects: final.objects, finalDiffering: final.differing};
    } finally { memory.close(); }
    t.diagnostic(JSON.stringify({measured: 'schema files executed whole by node:sqlite', ...whole}));
  };
  const done = await operatorCopy(t, work, {apply, open: async () => ({db: local.db}), afterSchema, measured: 'schema files read statement by statement by local workerd SQLite, terminator included'});
  if (whole) assert.deepEqual([whole.differing, whole.objects, whole.finalDiffering, whole.finalObjects], [0, whole.pinned, 0, done.pinned.length], describeDifference(whole));
  assert.deepEqual(done.shown.filter(entry => /\s$/.test(entry.sql ?? '')).map(entry => entry.name), [], 'no stored definition ends in whitespace');
  assert.deepEqual(done.pinned.filter(internalObject).map(entry => entry.name), []);
});

test('schema files and manifests written before the fix are refused with a reason; pinning an applied target still works', {skip}, async t => {
  // Schema files in the older format (terminator on its own line) store different text on a hosted database: never reused as emitted.
  const stale = copyWork(base, 'w-stale-schema');
  assert.equal((await call(['schema', '--work-dir', stale])).exitCode, 0);
  const {hash: indexHash, ...index} = json(stale, 'schema/index.json');
  assert.equal(index.version, 5, 'the index records the file layout');
  writeFileSync(join(stale, 'schema/index.json'), JSON.stringify({...index, version: 1, hash: copyHash({...index, version: 1})}));
  for (const command of ['schema', 'manifest']) {
    const refused = await call([command, '--work-dir', stale]);
    assert.equal(refused.exitCode, 1, JSON.stringify(refused.output));
    assert.match(refused.output.reason, /older layout/);
  }
  assert.equal(existsSync(join(stale, 'manifest')), false);
  // The documented escape hatch stays open for application objects. This target is what the hosted rehearsal left: the older
  // files' text as a hosted import stored it (a newline before each ";"). Its protocol objects (the tool's own tables, the
  // Auth sync tables) must still be exactly the generated ones: with the older text they are refused by name.
  const protocolStatement = sql => /^CREATE (?:TABLE|TRIGGER|(?:UNIQUE )?INDEX) "?(?:_d1_|app_auth_)/.test(sql) || /^CREATE (?:UNIQUE )?INDEX \S+ ON "?(?:_d1_|app_auth_)/.test(sql);
  const staleStatements = sqlFiles(join(stale, 'schema')).flatMap(file => parseSchemaFile(readFileSync(file, 'utf8')));
  const olderEverywhere = await target();
  for (const sql of staleStatements) await olderEverywhere.db.prepare(sql + '\n;').run();
  const protocolRefused = await call(['manifest', '--work-dir', stale, '--schema-from', 'target'], {inject: {target: {db: olderEverywhere.db}}});
  assert.equal(protocolRefused.exitCode, 1, JSON.stringify(protocolRefused.output));
  assert.ok(protocolRefused.output.protocolObjects.includes('app_auth_sync_control') || protocolRefused.output.protocolObjects.includes('_d1_copy_freeze_history'), JSON.stringify(protocolRefused.output));
  // The same target with the protocol objects as emitted is pinned as it is, then frozen with files in the current format and proven.
  const applied = await target(), inject = {target: {db: applied.db}};
  for (const sql of staleStatements) await applied.db.prepare(protocolStatement(sql) ? sql : sql + '\n;').run();
  assert.ok((await shownSchema(applied.db)).filter(entry => /\n$/.test(entry.sql ?? '')).length > 200, 'the target holds the older format\'s stored text');
  const pinnedFromTarget = await call(['manifest', '--work-dir', stale, '--schema-from', 'target'], {inject});
  assert.deepEqual([pinnedFromTarget.exitCode, pinnedFromTarget.output.schemaSource], [0, 'target'], JSON.stringify(pinnedFromTarget.output));
  assert.deepEqual(json(stale, 'manifest/snap-base/manifest.json').targetSchema.filter(internalObject), [], 'a schema read from a target leaves provider-internal objects out too');
  const recovered = await operatorProof(stale, {apply: files => applyFileText(applied.db, files), withTarget: use => use(inject, applied.db), manifest: pinnedFromTarget.output});
  assert.ok(recovered.shown.filter(entry => /\n$/.test(entry.sql ?? '')).length > 200 && recovered.shown.every(entry => !entry.name.startsWith('app_copy_')), 'released back to the pinned target schema');

  // A manifest built by an older version pins the provider's internal table: refused by name, not as an unexplained mismatch.
  const old = copyWork(base, 'w-stale-manifest'), local = await target(), direct = {target: {db: local.db}};
  assert.equal((await call(['manifest', '--work-dir', old])).exitCode, 0);
  assert.equal((await call(['schema', '--work-dir', old, '--apply-rehearsal'], {inject: direct})).exitCode, 0);
  const {hash: manifestHash, ...document} = json(old, 'manifest/snap-base/manifest.json');
  document.targetSchema = [...document.targetSchema, {type: 'table', name: '_cf_METADATA', tbl_name: '_cf_METADATA', sql: 'CREATE TABLE _cf_METADATA (\n        key INTEGER PRIMARY KEY,\n        value BLOB\n      )'}].sort((a, b) => a.type.localeCompare(b.type, 'en') || a.name.localeCompare(b.name, 'en'));
  document.targetSchemaHash = copyHash(document.targetSchema);
  const body = JSON.stringify({...document, hash: copyHash(document)});
  writeFileSync(join(old, 'manifest/snap-base/manifest.json'), body);
  writeFileSync(join(old, 'manifest/snap-base/summary.json'), JSON.stringify({...json(old, 'manifest/snap-base/summary.json'), manifestHash: copyHash(document), targetSchemaHash: document.targetSchemaHash, fileBytes: Buffer.byteLength(body), fileSha256: createHash('sha256').update(body).digest('hex')}));
  for (const command of ['auth-seed', 'import']) {
    const refused = await call([command, '--work-dir', old], {inject: direct});
    assert.equal(refused.exitCode, 1, JSON.stringify(refused.output));
    assert.match(refused.output.reason, /older version.*provider-internal/);
    assert.match(refused.output.reason, /out of the work directory/, 'a set-aside copy left under manifest/ would be loaded again');
  }
  assert.equal((await local.db.prepare('SELECT count(*) n FROM app_auth_sync_control').first()).n, 0, 'nothing was written');
});

/*
 * Failure mode recorded before the fix (hosted rehearsal on production data, 2026-10-02): the import fired runtime
 * triggers. `app_external_live_collaborator_insert` moved live-queue rows to import time + 1 hour and `verify`
 * failed; `app_external_live_observation_insert` (an external stream polled within five minutes of the import) and
 * the cursor capture chain (`app_cursor_live_insert` -> `app_cursor_capture_apply`, when capture is enabled) write
 * copied tables the same way and can create rows the source never had.
 * Expected: the triggers through which an import INSERT reaches a copied table do not exist during the import
 * (schema/ holds everything else; schema/post-import/ holds them), so every copied table equals the export whatever
 * the data and the clock; `auth-seed` and `import` refuse a target that already has them; after the import the
 * operator applies them and `verify` proves the copy, derived search and revision state included.
 */
const wire = column => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
test('importing rows fires no runtime trigger that writes a copied table: live collaborators, an external stream polled now, cursor capture enabled', {skip}, async t => {
  // An external stream observed live "now": its trigger condition depends on the clock at import time.
  await pg.unsafe(`INSERT INTO public.external_stream(id,external_streamer_id,platform,platform_video_id,title,status,actual_start_at,expires_at,last_polled_at,detected_via_stream_id,created_at,updated_at)
    VALUES($1::text::uuid,$2::text::uuid,'twitch','polled-now','observed live','live',now()-interval '1 minute',now()+interval '1 day',now(),$3::text::uuid,now(),now())`, [id(5200), id(5003), id(3004)]);
  t.after(() => pg.unsafe('DELETE FROM public.external_stream WHERE id=$1::text::uuid', [id(5200)]));
  const work = join(root, 'w-triggers'), local = await target(), inject = {target: {db: local.db}};
  const plan = await call(['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '16384', '--source-id', SOURCE_ID, '--namespace', NAMESPACE]);
  assert.equal(plan.exitCode, 0, JSON.stringify(plan.output));
  const exported = await call(['export', '--work-dir', work, '--snapshot-id', 'snap-triggers', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--generation', id(24), '--max-source-bytes', String(plan.output.requiredBudgetBytes)]);
  assert.equal(exported.exitCode, 0, JSON.stringify(exported.output));
  const manifest = await call(['manifest', '--work-dir', work]);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  const applied = await call(['schema', '--work-dir', work, '--apply-rehearsal'], {inject});
  assert.equal(applied.exitCode, 0, JSON.stringify(applied.output));
  // Capture is off on a new target by design. Turn it on, as a mistaken or early activation would, so the chain could fire.
  await local.db.prepare('UPDATE app_cursor_control SET capture_enabled=1 WHERE id=1').run();
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  const imported = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([imported.exitCode, imported.output.status, imported.output.rows], [0, 'imported', exported.output.rows], JSON.stringify(imported.output));

  // Every copied table the triggers write, against the source itself (not through the verifier).
  const source = {
    liveState: await pg.unsafe(`SELECT external_streamer_id::text id,platform,state,current_stream_id::text current_stream_id,${wire('wanted_until')} wanted_until,${wire('event_until')} event_until,revision::text revision FROM public.external_streamer_live_state ORDER BY 1,2`),
    collaborators: await pg.unsafe('SELECT id::text id,external_twitch_stream_id::text twitch,external_youtube_stream_id::text youtube FROM public.stream_collaborator ORDER BY 1'),
    groups: Number((await pg.unsafe('SELECT count(*)::text n FROM cursor_review.groups'))[0].n),
    liveStreams: Number((await pg.unsafe("SELECT count(*)::text n FROM public.stream WHERE status='live' AND NOT is_hidden"))[0].n),
  };
  const all = async sql => (await local.db.prepare(sql).all()).results;
  const copied = {
    liveState: await all('SELECT external_streamer_id id,platform,state,current_stream_id,wanted_until,event_until,CAST(revision AS TEXT) revision FROM public__external_streamer_live_state ORDER BY 1,2'),
    collaborators: await all('SELECT id,external_twitch_stream_id twitch,external_youtube_stream_id youtube FROM public__stream_collaborator ORDER BY 1'),
    groups: (await all('SELECT count(*) n FROM cursor_review__groups'))[0].n,
  };
  assert.ok(source.liveState.length === 1 && source.collaborators.length === 2 && source.liveStreams > 30, 'the source meets the trigger conditions');
  const written = {
    liveQueueRows: copied.liveState.length, liveQueueRowsChanged: source.liveState.filter(row => copyHash({...row}) !== copyHash(copied.liveState.find(x => x.id === row.id && x.platform === row.platform) ?? null)).length,
    collaboratorRowsChanged: source.collaborators.filter(row => copyHash({...row}) !== copyHash(copied.collaborators.find(x => x.id === row.id) ?? null)).length, cursorGroups: copied.groups,
  };
  t.diagnostic(JSON.stringify({measured: 'copied tables after import, before verification', source: {liveQueueRows: source.liveState.length, cursorGroups: source.groups, liveVisibleStreams: source.liveStreams}, target: written}));
  assert.deepEqual(written, {liveQueueRows: source.liveState.length, liveQueueRowsChanged: 0, collaboratorRowsChanged: 0, cursorGroups: source.groups}, 'the import wrote only the exported rows');
  assert.equal((await all('SELECT count(*) n FROM app_cursor_capture'))[0].n, 0, 'no capture was queued for an imported live stream');

  // The post-import triggers are required before the proof, which also proves the derived state built during the import.
  const early = await call(['verify', '--work-dir', work], {inject});
  assert.equal(early.exitCode, 1, JSON.stringify(early.output));
  assert.match(early.output.reason, /post-import/);
  // A freeze may be emitted as soon as the import is complete. Before the post-import files nothing of it is installed:
  // it reads "absent" (review finding: it read "partial-or-changed", whose remedy, the release files, cannot work here).
  const emittedEarly = await call(['freeze', '--work-dir', work, '--emit-sql']);
  assert.equal(emittedEarly.exitCode, 0, JSON.stringify(emittedEarly.output));
  const pending = await call(['status', '--work-dir', work, '--check-target'], {inject});
  assert.deepEqual([pending.output.target.snapshots[0].schema, pending.output.target.snapshots[0].operations], ['import-time', [{operationId: emittedEarly.output.operationId, freeze: 'absent'}]]);
  const completed = await call(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import'], {inject});
  assert.deepEqual([completed.exitCode, completed.output.appliedToRehearsal, completed.output.targetSchemaHash], [0, true, manifest.output.targetSchemaHash], JSON.stringify(completed.output));
  assert.match((await call(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import'], {inject})).output.reason, /already applied/);
  assert.equal((await call(['status', '--work-dir', work, '--check-target'], {inject})).output.target.snapshots[0].schema, 'final');
  const verified = await call(['verify', '--work-dir', work], {inject});
  assert.deepEqual([verified.exitCode, verified.output.status, verified.output.verification, verified.output.applicationRows], [0, 'verified', 'application-copy-verified', exported.output.rows], JSON.stringify(verified.output));
  const record = json(work, verified.output.artifact);
  assert.deepEqual(record.result.pending, [], 'song search, stream revisions and application search were built by the triggers that stayed, and proven');
  // After the import the runtime triggers are installed and work: a new live collaborator is queued.
  await local.db.prepare("INSERT INTO public__stream_collaborator(id,stream_id,raw_name,confidence,review_status,created_at,external_streamer_id) VALUES(?,?,'later',0.5,'approved','2026-10-02T00:00:00.000000Z',?)").bind(id(5199), id(3007), id(5003)).run();
  assert.equal((await all("SELECT count(*) n FROM public__external_streamer_live_state WHERE external_streamer_id='" + id(5003) + "'"))[0].n, 1, 'the runtime trigger exists after the copy');
  // A completed import stays confirmed on the final schema; nothing is imported again.
  const again = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([again.exitCode, again.output.status], [0, 'already-imported'], JSON.stringify(again.output));
});

test('the post-import triggers are refused before the import: a target with every file applied up front gets no row; an interrupted import resumes on the import-time schema only', {skip}, async t => {
  const work = copyWork(base, 'w-phases'), manifest = await call(['manifest', '--work-dir', work]);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  const emitted = await call(['schema', '--work-dir', work]);
  assert.equal(emitted.exitCode, 0, JSON.stringify(emitted.output));
  const index = json(work, 'schema/index.json'), document = json(work, 'manifest/snap-base/manifest.json');
  assert.deepEqual(index.postImport.triggers, ['app_cursor_live_insert', 'app_external_live_collaborator_insert', 'app_external_live_observation_insert', 'app_websub_record_0']);
  assert.deepEqual(document.deferredTriggers, index.postImport.triggers, 'the manifest pins which triggers wait');
  assert.deepEqual([emitted.output.postImportFiles, emitted.output.postImportStatements], [index.postImport.files.length, 4]);
  assert.equal(index.files.reduce((n, file) => n + file.statements, 0) + index.postImport.statements, index.statements);
  assert.notEqual(document.importSchemaHash, document.targetSchemaHash);
  const before = sqlFiles(join(work, 'schema')), after = sqlFiles(join(work, 'schema/post-import'));
  assert.ok(before.length === index.files.length && after.length === index.postImport.files.length && readFileSync(after[0], 'utf8').includes('AFTER the import'));
  assert.equal(before.some(file => /CREATE TRIGGER app_external_live_collaborator_insert /.test(readFileSync(file, 'utf8'))), false, 'schema/ holds no deferred trigger');

  // Everything applied up front (what the tool did before the fix). The post-import file refuses itself: its first statement
  // fails on a target without a completed import (external review round 1, finding 3c), and nothing of it stays.
  const upfront = await target(), eager = {target: {db: upfront.db}};
  await applyFileText(upfront.db, before);
  await assert.rejects(applyFileText(upfront.db, after), /JSON/i);
  assert.equal((await readTargetSchema(upfront.db)).hash, document.importSchemaHash, 'the gate left no object behind');
  // An operator who creates the triggers by hand anyway is refused by the tool before any row is written.
  const deferredSql = after.flatMap(file => parseSchemaFile(readFileSync(file, 'utf8'))).filter(sql => sql.startsWith('CREATE TRIGGER '));
  for (const sql of deferredSql) await upfront.db.prepare(sql).run();
  assert.equal((await readTargetSchema(upfront.db)).hash, manifest.output.targetSchemaHash);
  for (const command of ['auth-seed', 'import']) {
    const refused = await call([command, '--work-dir', work], {inject: eager});
    assert.equal(refused.exitCode, 1, JSON.stringify(refused.output));
    assert.match(refused.output.reason, /post-import triggers are already installed/);
  }
  assert.deepEqual((await upfront.db.prepare('SELECT (SELECT count(*) FROM app_auth_sync_control) control,(SELECT count(*) FROM _d1_import_state) identity,(SELECT count(*) FROM public__channel) rows').first()), {control: 0, identity: 0, rows: 0});

  // The normal order. An interrupted import resumes; if the triggers are applied before it has finished, it refuses.
  const local = await target(), seen = observed(local.db), inject = {target: {db: seen.db}};
  await applyFileText(local.db, before);
  assert.equal((await readTargetSchema(local.db)).hash, document.importSchemaHash);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  seen.state.failBefore = 5;
  const stopped = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([stopped.exitCode, stopped.output.status], [1, 'stopped'], JSON.stringify(stopped.output));
  seen.state.failBefore = null;
  // The post-import file cannot be applied while the import is unfinished: its gate fails on the target.
  await assert.rejects(applyFileText(local.db, after), /JSON/i);
  assert.equal((await readTargetSchema(local.db)).hash, document.importSchemaHash);
  // External review round 1, finding 3a. The import-time schema used to be checked once, before the chunk loop. Here one
  // deferred trigger (the inert one: its condition is false for imported rows, so values and final schema would both
  // still match) is created by hand while the import runs, after the tool's last read of the target and before the next
  // chunk's batch. Expected: that batch refuses itself, atomically; nothing of the chunk is written; the tool says why.
  const inert = deferredSql.find(sql => sql.startsWith('CREATE TRIGGER app_websub_record_0 '));
  const receipts = async () => (await local.db.prepare('SELECT count(*) n FROM _d1_import_chunk').first()).n, rowsWritten = () => seen.state.rowsWritten;
  seen.state.beforeChunk = {attempt: seen.state.attempt + 3, run: () => local.db.prepare(inert).run()};
  const racing = await call(['import', '--work-dir', work], {inject});
  seen.state.beforeChunk = null;
  assert.deepEqual([racing.exitCode, racing.output.status, racing.output.postImportTriggers], [1, 'stopped', 1], JSON.stringify(racing.output));
  assert.match(racing.output.reason, /a post-import trigger is installed.*refused by the target.*nothing of it was written/);
  const atStop = {receipts: await receipts(), forwarded: seen.state.forwarded.length, written: rowsWritten()};
  assert.equal(atStop.receipts, atStop.forwarded, 'the refused chunk left no receipt');
  assert.equal(new Set(seen.state.forwarded).size, atStop.forwarded);
  // While the trigger exists the import is refused at admission, by name and count, with no write.
  const blocked = await call(['import', '--work-dir', work], {inject});
  assert.equal(blocked.exitCode, 1, JSON.stringify(blocked.output));
  assert.match(blocked.output.reason, /1 of 4 post-import triggers are installed/);
  assert.deepEqual({receipts: await receipts(), forwarded: seen.state.forwarded.length, written: rowsWritten()}, atStop);
  // The operator removes it again (the index names them) and the import resumes where it stopped, with no repeated write.
  await local.db.prepare('DROP TRIGGER app_websub_record_0').run();
  const resumed = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([resumed.exitCode, resumed.output.status, resumed.output.applied + resumed.output.skipped], [0, 'imported', manifest.output.chunks], JSON.stringify(resumed.output));
  assert.ok(resumed.output.skipped >= 4, 'acknowledged chunks were not written again');
  assert.deepEqual([seen.state.forwarded.length, new Set(seen.state.forwarded).size, await receipts()], [manifest.output.chunks, manifest.output.chunks, manifest.output.chunks], 'every chunk reached the target exactly once');
  assert.equal((await local.db.prepare('SELECT import_schema_hash h FROM _d1_import_state WHERE id=1').first()).h, document.importSchemaHash, 'the import identity is bound to the import-time schema');
  // A freeze emitted now cannot install before the post-import files: its object count is the final schema's.
  const frozen = await call(['freeze', '--work-dir', work, '--emit-sql']);
  assert.equal(frozen.exitCode, 0, JSON.stringify(frozen.output));
  const freezeFiles = sqlFiles(join(work, 'freeze', frozen.output.operationId));
  await assert.rejects(applyFileText(local.db, freezeFiles.slice(0, 1)), /CHECK|constraint/i);
  await applyFileText(local.db, after);
  // The refused freeze file left its history row and control table (statement by statement); its own release removes them.
  assert.equal((await call(['release', '--work-dir', work, '--emit-sql', '--operation-id', frozen.output.operationId])).exitCode, 0);
  await applyFileText(local.db, sqlFiles(join(work, 'release', frozen.output.operationId)));
  const proven = await call(['verify', '--work-dir', work], {inject});
  assert.deepEqual([proven.exitCode, proven.output.status], [0, 'verified'], JSON.stringify(proven.output));
  // Review finding: with the completion record of this import still in the work directory, `verify` against an empty
  // replacement (schema applied, nothing imported) advised applying the post-import files, which then blocks its import.
  // Expected: the import is confirmed on the target, read-only, before that advice is given.
  const replacement = await target();
  await applyFileText(replacement.db, before);
  const wrongTarget = await call(['verify', '--work-dir', work], {inject: {target: {db: replacement.db}}});
  assert.equal(wrongTarget.exitCode, 1, JSON.stringify(wrongTarget.output));
  assert.match(wrongTarget.output.reason, /does not confirm the completed import.*run import/);
  assert.doesNotMatch(wrongTarget.output.reason, /post-import schema files are not applied/);
  assert.equal((await readTargetSchema(replacement.db)).hash, document.importSchemaHash, 'nothing was changed on it');
});

test('a bound import accepts receipts only as the database guard allows: an older importer is refused, a waiting trigger in any letter case is refused, and unbound receipts are never adopted', {skip}, async t => {
  // Failure modes recorded before the fix (external review round 2, findings 1 and 2). The binding lived on the import
  // identity and the trigger condition only in SQL this tool sends. An older importer that resumed a bound import (its
  // receipt statement has neither) wrote further chunks, also with a waiting trigger present, and the identity lent its
  // binding to them: confirmation counted receipts and heads only. And a waiting trigger created as APP_... (SQLite names
  // are case-insensitive) was not seen by the name comparison, so imported rows fired it.
  // Expected: the database refuses those receipts itself; a trigger name in any letter case counts; receipts without this
  // binding are never adopted as applied, never complete the import and never open the post-import step.
  const work = copyWork(base, 'w-older-writer'), local = await target(), seen = observed(local.db), inject = {target: {db: seen.db}};
  const manifest = await call(['manifest', '--work-dir', work]);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal'], {inject})).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  const receipts = async () => (await local.db.prepare('SELECT count(*) n FROM _d1_import_chunk').first()).n;
  const deferredSql = sqlFiles(join(work, 'schema/post-import')).flatMap(file => parseSchemaFile(readFileSync(file, 'utf8'))).filter(sql => sql.startsWith('CREATE TRIGGER '));
  const upper = name => deferredSql.find(sql => sql.startsWith('CREATE TRIGGER ' + name + ' ')).replace('CREATE TRIGGER ' + name + ' ', 'CREATE TRIGGER ' + name.toUpperCase() + ' ');
  seen.state.failBefore = 5;
  assert.equal((await call(['import', '--work-dir', work], {inject})).output.status, 'stopped');
  seen.state.failBefore = null;
  const partial = await receipts();
  assert.equal(partial, 4);

  // An older importer resumes, with its own receipt statement: refused by the database, without and with a waiting trigger.
  seen.state.legacyReceipt = true;
  const older = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([older.exitCode, older.output.status], [1, 'stopped'], JSON.stringify(older.output));
  assert.match(older.output.reason, /refused by the target.*receipt without this import's binding.*nothing of it was written/);
  seen.state.beforeChunk = {attempt: seen.state.attempt + 1, run: () => local.db.prepare(upper('app_websub_record_0')).run()};
  const olderWithTrigger = await call(['import', '--work-dir', work], {inject});
  seen.state.beforeChunk = null; seen.state.legacyReceipt = false;
  assert.equal(olderWithTrigger.exitCode, 1, JSON.stringify(olderWithTrigger.output));
  assert.equal(await receipts(), partial, 'nothing an older importer sent was written');
  await local.db.prepare('DROP TRIGGER app_websub_record_0').run();

  // This tool's own statement, with a waiting trigger created in upper case between two chunks: the next chunk is refused.
  seen.state.beforeChunk = {attempt: seen.state.attempt + 2, run: () => local.db.prepare(upper('app_external_live_collaborator_insert')).run()};
  const racing = await call(['import', '--work-dir', work], {inject});
  seen.state.beforeChunk = null;
  assert.deepEqual([racing.exitCode, racing.output.status, racing.output.postImportTriggers], [1, 'stopped', 1], JSON.stringify(racing.output));
  assert.match(racing.output.reason, /a post-import trigger is installed.*refused by the target.*nothing of it was written/);
  assert.equal(await receipts(), partial + 1, 'the chunk before the trigger was written, the one after it was not');
  const blocked = await call(['import', '--work-dir', work], {inject});
  assert.match(blocked.output.reason, /1 of 4 post-import triggers are installed/, 'admission counts it whatever its letter case');
  await local.db.prepare('DROP TRIGGER app_external_live_collaborator_insert').run();

  // An operator drops the database guard while an older importer runs: its receipts are written, without the binding.
  // Nothing adopts them: completion refuses, and with the guard restored import, the post-import file and verify refuse.
  const guardSql = sqlFiles(join(work, 'schema')).flatMap(file => parseSchemaFile(readFileSync(file, 'utf8'))).find(sql => sql.startsWith('CREATE TRIGGER _d1_import_chunk_guard '));
  assert.ok(guardSql, 'the schema files create the receipt guard');
  seen.state.beforeChunk = {attempt: seen.state.attempt + 1, run: () => local.db.prepare('DROP TRIGGER _d1_import_chunk_guard').run()};
  seen.state.legacyReceipt = true;
  const unguarded = await call(['import', '--work-dir', work], {inject});
  seen.state.beforeChunk = null; seen.state.legacyReceipt = false;
  assert.equal(unguarded.exitCode, 1, JSON.stringify(unguarded.output));
  assert.match(unguarded.output.reason, /import completion refused/);
  assert.equal(await receipts(), manifest.output.chunks, 'every chunk has a receipt, some of them unbound');
  assert.ok((await local.db.prepare('SELECT count(*) n FROM _d1_import_chunk WHERE import_schema_hash IS NULL').first()).n > 0);
  await local.db.prepare(guardSql).run();
  assert.equal((await readTargetSchema(local.db)).hash, json(work, 'manifest/snap-base/manifest.json').importSchemaHash);
  const adopted = await call(['import', '--work-dir', work], {inject});
  assert.equal(adopted.exitCode, 1, JSON.stringify(adopted.output));
  assert.match(adopted.output.reason, /without this import's binding/);
  await assert.rejects(applyFileText(local.db, sqlFiles(join(work, 'schema/post-import'))), /JSON/i);
  assert.equal((await call(['verify', '--work-dir', work], {inject})).exitCode, 1);
  assert.equal((await local.db.prepare('SELECT phase FROM app_auth_sync_control WHERE id=1').first()).phase, 'closed', 'the Auth gate never opened');
});

test('application completion is recorded on the target before the Auth gate opens, and the post-import file needs it; an unknown chunk outcome stays unknown', {skip}, async t => {
  // Failure modes recorded before the fix (external review round 2, findings 3 and 4). (3) Nothing on the target recorded
  // that every chunk had arrived: the Auth finalisation checks the seed, not the chunks, and the post-import gate trusted
  // the Auth phase. A target restored, after the chunks and before finalisation, to its state just after auth-seed and the
  // import identity (no receipts) still had its Auth gate opened, and the post-import triggers were then accepted.
  // (4) After a chunk error the tool read whether a waiting trigger exists now and, if so, said the chunk wrote nothing,
  // even when the chunk had committed and only its reply was lost.
  // Expected: one statement checks the bound receipt count and every table head and records completion once, before the
  // Auth finalisation is sent; the post-import gate requires that record and the open Auth gate; an outcome stays unknown
  // unless the target's own refusal proves it, and a trigger installed now is reported on its own.
  const work = copyWork(base, 'w-completion'), manifest = await call(['manifest', '--work-dir', work]);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  assert.equal((await call(['schema', '--work-dir', work])).exitCode, 0);
  const schemaFiles = sqlFiles(join(work, 'schema')), postImport = sqlFiles(join(work, 'schema/post-import'));
  const inert = postImport.flatMap(file => parseSchemaFile(readFileSync(file, 'utf8'))).find(sql => sql.startsWith('CREATE TRIGGER app_websub_record_0 '));
  const state = db => db.prepare('SELECT s.completed_at, c.phase, (SELECT count(*) FROM _d1_import_chunk) receipts FROM _d1_import_state s, app_auth_sync_control c WHERE s.id=1 AND c.id=1').first();

  // (3) Restored, during finalisation, to just after auth-seed and the import identity: no receipts.
  const restored = await target(), watched = observed(restored.db), inject = {target: {db: watched.db}};
  await applyFileText(restored.db, schemaFiles);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  watched.state.beforeSql = {prefix: 'UPDATE _d1_import_state SET completed_at', run: () => restored.db.prepare('DELETE FROM _d1_import_chunk').run()};
  const finalised = await call(['import', '--work-dir', work], {inject});
  assert.deepEqual([finalised.exitCode, finalised.output.status], [1, 'stopped'], JSON.stringify(finalised.output));
  assert.match(finalised.output.reason, /import completion refused/);
  assert.equal(finalised.output.receipts, 0);
  assert.deepEqual(await state(restored.db), {completed_at: null, phase: 'closed', receipts: 0}, 'the Auth gate did not open');
  await assert.rejects(applyFileText(restored.db, postImport), /JSON/i, 'the post-import file needs the completion record');
  // The narrower window: restored after the completion was recorded and before the Auth finalisation (a separate
  // request). The Auth gate opens on an incomplete target, but the completion record went with the restore, so the
  // post-import file is still refused and nothing confirms the import.
  const window = await target(), between = observed(window.db), windowInject = {target: {db: between.db}};
  await applyFileText(window.db, schemaFiles);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: windowInject})).output.status, 'seeded');
  between.state.beforeSql = {prefix: 'WITH seed_ids', run: async () => { await window.db.prepare('DELETE FROM _d1_import_chunk').run(); await window.db.prepare('UPDATE _d1_import_state SET completed_at=NULL').run(); }};
  const opened = await call(['import', '--work-dir', work], {inject: windowInject});
  assert.equal(opened.exitCode, 0, JSON.stringify(opened.output));
  assert.deepEqual(await state(window.db), {completed_at: null, phase: 'identity-ready', receipts: 0});
  await assert.rejects(applyFileText(window.db, postImport), /JSON/i, 'the post-import file needs the completion record, not only the Auth phase');
  assert.match((await call(['verify', '--work-dir', work], {inject: windowInject})).output.reason, /does not confirm the completed import/);

  // (4) A chunk commits, its reply is lost, and only then is a waiting trigger installed.
  const lost = await target(), seen = observed(lost.db), target2 = {target: {db: seen.db}};
  await applyFileText(lost.db, schemaFiles);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: target2})).output.status, 'seeded');
  seen.state.loseAfter = 3; seen.state.afterLoss = () => lost.db.prepare(inert).run();
  const unknown = await call(['import', '--work-dir', work], {inject: target2});
  seen.state.loseAfter = null; seen.state.afterLoss = null;
  assert.deepEqual([unknown.exitCode, unknown.output.status, unknown.output.postImportTriggers], [1, 'stopped', 1], JSON.stringify(unknown.output));
  assert.match(unknown.output.reason, /outcome is unknown/);
  assert.doesNotMatch(unknown.output.reason, /nothing of it was written/);
  assert.match(unknown.output.reason, /post-import trigger.*installed on the target now/);
  assert.equal(ledger(work, 'target').filter(entry => entry.phase === 'chunk').at(-1).status, 'unknown');
  assert.equal((await state(lost.db)).receipts, 3, 'the chunk had committed');
  await lost.db.prepare('DROP TRIGGER app_websub_record_0').run();
  // External review round 3, finding 2: the completion statement commits, its reply is lost, and only then does the target
  // show fewer receipts (a restore). A count read after the failure says nothing about that request: the outcome is
  // unknown, and the count is reported on its own.
  const committed = await target(), lostReply = observed(committed.db), target3 = {target: {db: lostReply.db}};
  await applyFileText(committed.db, schemaFiles);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject: target3})).output.status, 'seeded');
  lostReply.state.loseOnce = 'SELECT completed_at FROM _d1_import_state';
  lostReply.state.onLoseOnce = () => committed.db.prepare('DELETE FROM _d1_import_chunk WHERE rowid IN (SELECT rowid FROM _d1_import_chunk LIMIT 5)').run();
  const later = await call(['import', '--work-dir', work], {inject: target3});
  assert.deepEqual([later.exitCode, later.output.status, later.output.receipts], [1, 'stopped', manifest.output.chunks - 5], JSON.stringify(later.output));
  assert.match(later.output.reason, /completion outcome is unknown/);
  assert.match(later.output.reason, /Separately: the target holds \d+ of \d+ receipts now/);
  assert.doesNotMatch(later.output.reason, /Nothing was recorded|refused/);
  assert.equal(ledger(work, 'target').filter(entry => entry.phase === 'complete').at(-1).status, 'unknown');
  assert.equal(typeof (await state(committed.db)).completed_at, 'string', 'the request had committed');

  // The completion statement commits and its reply is lost: the next run completes once, keeping the first record.
  seen.state.loseOnce = 'SELECT completed_at FROM _d1_import_state';
  const unsure = await call(['import', '--work-dir', work], {inject: target2});
  assert.deepEqual([unsure.exitCode, unsure.output.status], [1, 'stopped'], JSON.stringify(unsure.output));
  assert.match(unsure.output.reason, /completion outcome is unknown/);
  const recorded = await state(lost.db);
  assert.equal(typeof recorded.completed_at, 'string');assert.equal(recorded.phase, 'closed');
  const finished = await call(['import', '--work-dir', work], {inject: target2});
  assert.deepEqual([finished.exitCode, finished.output.status, finished.output.phase], [0, 'imported', 'identity-ready'], JSON.stringify(finished.output));
  assert.deepEqual(await state(lost.db), {completed_at: recorded.completed_at, phase: 'identity-ready', receipts: manifest.output.chunks}, 'completion was recorded once');
  // One entry per attempt at completion in this work directory: restored target, narrower window, the reply lost before a
  // restore, then this target twice.
  assert.deepEqual(ledger(work, 'target').filter(entry => entry.phase === 'complete').map(entry => entry.status), ['refused', 'completed', 'unknown', 'unknown', 'already-completed']);
  assert.equal((await call(['import', '--work-dir', work], {inject: target2})).output.status, 'already-imported');
  await applyFileText(lost.db, postImport);
  assert.equal((await readTargetSchema(lost.db)).hash, manifest.output.targetSchemaHash, 'the gate left nothing behind');
});

test('a manifest whose pinned protocol objects are not the generated ones is refused on load by every command, before the target is touched', {skip}, async t => {
  // Failure mode recorded before the fix (external review round 4). The exact comparison of protocol objects ran only when a
  // manifest was built. A version-5 manifest built by the previous tool version from a target whose _d1_import_state gave
  // completed_at a DEFAULT (accepted by that version's target mode) was still accepted by the loader and by import
  // admission; the target kept its pre-marked identity and the round-3 defect survived the upgrade.
  // Expected: the loader compares the pinned protocol objects with the current generated definitions for every command
  // that uses a manifest, before any target access; and no version-5 manifest is accepted, since none can be known to
  // have passed that comparison. The documents below are re-sealed, so their own hashes are valid.
  const work = copyWork(base, 'w-pinned-protocol'), local = await target(), seen = observed(local.db), inject = {target: {db: seen.db}};
  assert.equal((await call(['manifest', '--work-dir', work])).exitCode, 0);
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal'], {inject})).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  assert.equal((await call(['import', '--work-dir', work], {inject})).output.status, 'imported');
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import'], {inject})).exitCode, 0);
  const current = json(work, 'manifest/snap-base/manifest.json');
  const reseal = (version, change) => {
    const {hash, ...core} = structuredClone(current);
    core.version = version;
    core.targetSchema = schemaFingerprint(core.targetSchema.map(entry => change(entry))).schema;
    core.targetSchemaHash = copyHash(core.targetSchema);
    core.importSchemaHash = importSchemaFingerprint(core.targetSchema, core.deferredTriggers).hash;
    const body = JSON.stringify({...core, hash: copyHash(core)});
    writeFileSync(join(work, 'manifest/snap-base/manifest.json'), body);
    writeFileSync(join(work, 'manifest/snap-base/summary.json'), JSON.stringify({...json(work, 'manifest/snap-base/summary.json'), manifestHash: copyHash(core), targetSchemaHash: core.targetSchemaHash, importSchemaHash: core.importSchemaHash, fileBytes: Buffer.byteLength(body), fileSha256: createHash('sha256').update(body).digest('hex')}));
  };
  const markedComplete = entry => entry.name === '_d1_import_state' && entry.type === 'table' ? {...entry, sql: entry.sql.replace('completed_at TEXT', 'completed_at TEXT DEFAULT CURRENT_TIMESTAMP')} : entry;
  const untouched = () => ({prepared: seen.state.prepared ?? 0, batches: seen.state.batches, written: seen.state.rowsWritten});
  const refuse = async (label, pattern, objects) => {
    const before = untouched();
    for (const args of [['import'], ['auth-seed'], ['verify'], ['status', '--check-target']]) {
      const refused = await call([...args, '--work-dir', work], {inject});
      assert.equal(refused.exitCode, 1, label + ' ' + args[0] + ': ' + JSON.stringify(refused.output));
      assert.match(refused.output.reason, pattern, label + ' ' + args[0]);
      if (objects) assert.deepEqual(refused.output.protocolObjects, objects, label + ' ' + args[0]);
    }
    for (const kind of ['freeze', 'release']) {
      const emitted = await call([kind, '--work-dir', work, '--emit-sql', '--operation-id', id(77)]);
      assert.equal(emitted.exitCode, 1, label + ' ' + kind + ': ' + JSON.stringify(emitted.output));
      assert.match(emitted.output.reason, pattern, label + ' ' + kind);
    }
    assert.deepEqual(untouched(), before, label + ': refused before any access to the target');
  };
  // (1) A version-5 document, unchanged otherwise, as the previous tool version wrote it, with the pre-marking DEFAULT pinned.
  reseal(5, markedComplete);
  await refuse('version 5', /older version of this tool.*rebuild the manifest and start the target again/);
  // (2) A version-6 document whose pinned protocol object differs from the generated one.
  reseal(current.version, markedComplete);
  await refuse('version 6, altered', /pinned protocol objects differ from the generated ones/, ['_d1_import_state']);
  // (3) Untouched, it is accepted.
  writeFileSync(join(work, 'manifest/snap-base/manifest.json'), JSON.stringify(current));
  const {hash: currentHash, ...currentCore} = current, currentBody = JSON.stringify(current);
  writeFileSync(join(work, 'manifest/snap-base/summary.json'), JSON.stringify({...json(work, 'manifest/snap-base/summary.json'), manifestHash: currentHash, targetSchemaHash: current.targetSchemaHash, importSchemaHash: current.importSchemaHash, fileBytes: Buffer.byteLength(currentBody), fileSha256: createHash('sha256').update(currentBody).digest('hex')}));
  assert.equal(copyHash(currentCore), currentHash);
  assert.equal((await call(['import', '--work-dir', work], {inject})).output.status, 'already-imported');
});

test('an import that is not bound to the import-time schema cannot be adopted: import, freeze and verify refuse it, also under a rebuilt manifest', {skip}, async t => {
  // Failure mode recorded before the fix (external review round 1, finding 3b). The refusal of an older manifest advised
  // rebuilding it; afterwards the completion record and the receipts of an import made with every trigger present were
  // accepted, because nothing on the target said under which schema the import had run, and the completion shortcut came
  // before the import-schema check.
  // Expected: the import identity carries the import-time schema hash it began under. Receipts without that binding (an
  // import by an older tool version) or with another one are refused by `import`, by the freeze files and by `verify`;
  // rebuilding the manifest does not create the binding. The only way forward is a fresh import into an empty database.
  const work = copyWork(base, 'w-legacy'), local = await target(), inject = {target: {db: local.db}};
  const manifest = await call(['manifest', '--work-dir', work]);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal'], {inject})).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  assert.equal((await call(['import', '--work-dir', work], {inject})).output.status, 'imported');
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import'], {inject})).exitCode, 0);
  assert.equal((await local.db.prepare('SELECT import_schema_hash h FROM _d1_import_state WHERE id=1').first()).h, manifest.output.importSchemaHash);
  assert.equal((await call(['import', '--work-dir', work], {inject})).output.status, 'already-imported', 'a bound, completed import is confirmed');
  const applyAtomic = async files => { for (const file of files) await local.db.batch(parseSchemaFile(readFileSync(file, 'utf8')).map(sql => local.db.prepare(sql))); };
  const refusals = async label => {
    for (const command of ['import', 'verify']) {
      const refused = await call([command, '--work-dir', work], {inject});
      assert.equal(refused.exitCode, 1, label + ' ' + command + ': ' + JSON.stringify(refused.output));
      assert.match(refused.output.reason, /not bound to this manifest's import-time schema.*empty database/, label + ' ' + command);
    }
    // `freeze --emit-sql` writes files and touches no target; the files refuse on the target, as one batch, leaving nothing.
    const frozen = await call(['freeze', '--work-dir', work, '--emit-sql']);
    assert.equal(frozen.exitCode, 0, JSON.stringify(frozen.output));
    await assert.rejects(applyAtomic(sqlFiles(join(work, 'freeze', frozen.output.operationId)).slice(0, 1)), /import_schema_hash|CHECK|constraint/i, label);
    assert.deepEqual(await local.db.prepare("SELECT (SELECT count(*) FROM _d1_copy_freeze_history) history,(SELECT count(*) FROM sqlite_schema WHERE name='app_copy_freeze') control").first(), {history: 0, control: 0}, label);
  };
  // An identity without the binding value, then the same under a manifest rebuilt from the target, as the older refusal
  // used to suggest.
  await local.db.prepare('UPDATE _d1_import_state SET import_schema_hash=NULL WHERE id=1').run();
  await refusals('unbound identity');
  renameSync(join(work, 'manifest/snap-base'), join(root, 'legacy-manifest-moved-out'));
  const rebuilt = await call(['manifest', '--work-dir', work, '--schema-from', 'target'], {inject});
  assert.deepEqual([rebuilt.exitCode, rebuilt.output.schemaSource], [0, 'target'], JSON.stringify(rebuilt.output));
  await refusals('unbound identity, rebuilt manifest');
  // The exact shape an older tool version left: no binding columns and no receipt guards (every trigger present, receipts
  // complete). Such a target cannot even be pinned: its triggers are not the generated ones.
  for (const name of ['_d1_import_state_guard', '_d1_import_chunk_guard']) await local.db.prepare('DROP TRIGGER ' + name).run();
  for (const column of ['import_schema_hash', 'absent_triggers', 'completed_at']) await local.db.prepare('ALTER TABLE _d1_import_state DROP COLUMN ' + column).run();
  await local.db.prepare('ALTER TABLE _d1_import_chunk DROP COLUMN import_schema_hash').run();
  renameSync(join(work, 'manifest/snap-base'), join(root, 'legacy-manifest-moved-out-2'));
  const older = await call(['manifest', '--work-dir', work, '--schema-from', 'target'], {inject});
  assert.equal(older.exitCode, 1, JSON.stringify(older.output));
  assert.match(older.output.reason, /triggers differ from the generated schema/);
  assert.equal((await local.db.prepare('SELECT count(*) n FROM _d1_import_chunk').first()).n, manifest.output.chunks, 'the receipts are all there; they are not what is missing');
});

test('schema files, manifests and a pinned target must agree on which triggers wait for the import', {skip}, async t => {
  // Review findings. (a) The statements hash does not say how the statements are split, so files emitted by one version of
  // the split were accepted as "already-emitted" beside a manifest built with another; the mismatch only showed after hosted
  // DDL. (b) `manifest --schema-from target` pinned whatever triggers the target showed, although only the generated ones
  // were analysed: an extra or altered trigger would fire for every imported row. (c) The advice for a partly applied
  // post-import step named "remaining files"; there is one file. Expected: each is refused with a reason that can be acted on.
  const split = copyWork(base, 'w-split');
  assert.equal((await call(['schema', '--work-dir', split])).exitCode, 0);
  const {hash: indexHash, ...index} = json(split, 'schema/index.json'), other = {...index, postImport: {...index.postImport, triggers: index.postImport.triggers.slice(1)}};
  writeFileSync(join(split, 'schema/index.json'), JSON.stringify({...other, hash: copyHash(other)}));
  for (const command of ['schema', 'manifest']) {
    const refused = await call([command, '--work-dir', split]);
    assert.equal(refused.exitCode, 1, JSON.stringify(refused.output));
    assert.match(refused.output.reason, /split the schema differently/);
    assert.match(refused.output.reason, /out of the work directory/);
  }
  const first = copyWork(base, 'w-split-manifest');
  assert.equal((await call(['manifest', '--work-dir', first])).exitCode, 0);
  const summary = json(first, 'manifest/snap-base/summary.json');
  assert.deepEqual(summary.postImportTriggers, index.postImport.triggers, 'the manifest summary names the split it was built with');
  writeFileSync(join(first, 'manifest/snap-base/summary.json'), JSON.stringify({...summary, postImportTriggers: summary.postImportTriggers.slice(1)}));
  const late = await call(['schema', '--work-dir', first]);
  assert.equal(late.exitCode, 1, JSON.stringify(late.output));
  assert.match(late.output.reason, /manifest in this work directory.*split/);
  assert.equal(existsSync(join(first, 'schema')), false);

  // (b) and (c): a target pinned as it is.
  const work = copyWork(base, 'w-target-triggers');
  assert.equal((await call(['schema', '--work-dir', work])).exitCode, 0);
  const files = sqlFiles(join(work, 'schema')), later = sqlFiles(join(work, 'schema/post-import')), waiting = json(work, 'schema/index.json').postImport.triggers;
  const pin = async db => call(['manifest', '--work-dir', work, '--schema-from', 'target'], {inject: {target: {db}}});
  const extra = await target();
  await applyFileText(extra.db, files);
  await extra.db.prepare('CREATE TRIGGER app_hand_made AFTER INSERT ON public__stream_collaborator BEGIN UPDATE public__external_streamer_live_state SET wanted_until=wanted_until; END').run();
  const altered = await target();
  await applyFileText(altered.db, files);
  await altered.db.prepare('DROP TRIGGER app_external_live_archive_insert_bound').run();
  await altered.db.prepare('CREATE TRIGGER app_external_live_archive_insert_bound AFTER INSERT ON public__external_streamer_live_state BEGIN UPDATE public__external_streamer_live_state SET revision=revision; END').run();
  for (const [name, db] of [['extra', extra.db], ['altered', altered.db]]) {
    const refused = await pin(db);
    assert.equal(refused.exitCode, 1, name + ': ' + JSON.stringify(refused.output));
    assert.match(refused.output.reason, /triggers differ from the generated schema/, name);
    assert.equal(refused.output.differingTriggers, 1, name);
  }
  const partial = await target();
  await applyFileText(partial.db, files);
  for (const sql of parseSchemaFile(readFileSync(later[0], 'utf8')).filter(statement => statement.startsWith('CREATE TRIGGER ')).slice(0, 2)) await partial.db.prepare(sql).run();
  const half = await pin(partial.db);
  assert.equal(half.exitCode, 1, JSON.stringify(half.output));
  assert.match(half.output.reason, /some but not all post-import triggers.*drop the ones that exist.*apply schema\/post-import\/\*\.sql again/);
  assert.deepEqual([later.length, waiting.length], [1, 4], 'one post-import file holds every deferred trigger');
  assert.equal(existsSync(join(work, 'manifest')), false, 'no manifest was written for a refused target');
  // External review round 1, finding 2. Every trigger is identical, yet the target's own table definitions change what an
  // import can write: the deferred triggers were computed from the generated schema, not from the schema that is pinned.
  // The reviewer's case: a target constraint `public__stream.x REFERENCES app_reverse_revision(candidate_revision) ON
  // UPDATE CASCADE` (with the unique index it needs). The retained trigger app_reverse_stream_INSERT increments that
  // revision, and the foreign-key action then rewrites the copied stream row during the import. A table-level
  // ON CONFLICT REPLACE on the target bypassed the refusal the same way.
  // Expected: the analysis runs on the definitions that are pinned and must give exactly the generated split; otherwise
  // the target is refused, before the import (deferred triggers absent) and after it (present) alike.
  const withAction = async db => {
    await db.prepare('CREATE UNIQUE INDEX operator_revision ON app_reverse_revision(candidate_revision)').run();
    await db.prepare('ALTER TABLE public__stream ADD COLUMN operator_probe INTEGER REFERENCES app_reverse_revision(candidate_revision) ON UPDATE CASCADE').run();
  };
  const cascading = await target(), cascadingFinal = await target(), replacing = await target();
  await applyFileText(cascading.db, files); await withAction(cascading.db);
  await applyFileText(cascadingFinal.db, files);
  for (const sql of parseSchemaFile(readFileSync(later[0], 'utf8')).filter(statement => statement.startsWith('CREATE TRIGGER '))) await cascadingFinal.db.prepare(sql).run();
  await withAction(cascadingFinal.db);
  await applyFileText(replacing.db, files);
  await replacing.db.prepare("ALTER TABLE public__channel ADD COLUMN operator_probe TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 'x'").run();
  for (const [name, db, fields] of [['foreign-key action, before the import', cascading.db, {generatedDeferred: 4, analysedDeferred: 5}], ['foreign-key action, after the import', cascadingFinal.db, {generatedDeferred: 4, analysedDeferred: 5}], ['conflict clause', replacing.db, {generatedDeferred: 4}]]) {
    const refused = await pin(db);
    assert.equal(refused.exitCode, 1, name + ': ' + JSON.stringify(refused.output));
    assert.match(refused.output.reason, /target's own definitions change what an import can write/, name);
    for (const [key, value] of Object.entries(fields)) assert.equal(refused.output[key], value, name + ' ' + key);
  }
  assert.equal(existsSync(join(work, 'manifest')), false);
  // External review round 3, finding 1. The tool's own protocol objects (the import identity and receipt tables, the
  // freeze history, the Auth sync tables, with their indexes and triggers) carry its guarantees; a target whose definition
  // of one of them differs is refused by name, whatever the trigger analysis says. The reviewer's case: completed_at with
  // a DEFAULT would mark the identity complete when it is written, before any chunk.
  const protocolStatements = files.flatMap(file => parseSchemaFile(readFileSync(file, 'utf8')));
  const variants = [
    ['_d1_import_state', sql => sql.startsWith('CREATE TABLE _d1_import_state ') ? sql.replace('completed_at TEXT', 'completed_at TEXT DEFAULT CURRENT_TIMESTAMP') : sql],
    ['_d1_import_chunk', sql => sql.startsWith('CREATE TABLE _d1_import_chunk ') ? sql.replace('import_schema_hash TEXT', "import_schema_hash TEXT DEFAULT 'pinned'") : sql],
    ['app_auth_sync_control', sql => sql.startsWith('CREATE TABLE app_auth_sync_control') ? sql.replace("CHECK(phase IN ('closed','identity-ready'))", "CHECK(phase IN ('closed','identity-ready','open'))") : sql],
  ];
  for (const [name, change] of variants) {
    const changed = await target();
    const altered = protocolStatements.map(change);
    assert.notDeepEqual(altered, protocolStatements, name);
    for (const sql of altered) await changed.db.prepare(sql).run();
    const refused = await pin(changed.db);
    assert.equal(refused.exitCode, 1, name + ': ' + JSON.stringify(refused.output));
    assert.match(refused.output.reason, /the target's definition of a protocol object differs from the generated one/, name);
    assert.deepEqual(refused.output.protocolObjects, [name], name);
  }
  const indexed = await target();
  await applyFileText(indexed.db, files);
  await indexed.db.prepare('CREATE INDEX operator_receipt_lookup ON _d1_import_chunk(chunk_hash)').run();
  const extraIndex = await pin(indexed.db);
  assert.deepEqual([extraIndex.exitCode, extraIndex.output.protocolObjects], [1, ['operator_receipt_lookup']], 'an extra object on a protocol table is refused too');
  assert.equal(existsSync(join(work, 'manifest')), false);
  // What target mode is for: an object that is not a trigger differs and was inspected. It is pinned as it is. An index,
  // unique or not, cannot change the analysis: it adds no foreign-key action and no replacing conflict policy (a
  // statement under REPLACE is already assumed to delete on its table, whatever is unique there).
  const accepted = await target();
  await applyFileText(accepted.db, files);
  await accepted.db.prepare('CREATE INDEX operator_inspected_extra ON public__channel(slug)').run();
  await accepted.db.prepare('CREATE UNIQUE INDEX operator_inspected_unique ON public__channel(slug,id)').run();
  const pinned = await pin(accepted.db);
  assert.deepEqual([pinned.exitCode, pinned.output.schemaSource], [0, 'target'], JSON.stringify(pinned.output));
  assert.deepEqual(json(work, 'manifest/snap-base/manifest.json').targetSchema.filter(entry => entry.name.startsWith('operator_inspected_')).length, 2);
});

test('a proof request without a reply is repeated, then reported as an interrupted proof, never as differing values', {skip}, async t => {
  // Failure mode recorded before the fix (hosted rehearsal 2, 2026-10-02): 80 seconds into a 15-minute proof one read-only
  // batch hit the transport's 30 s client timeout. `verify` answered "copy is not proven: the target does not match the
  // manifest" and closed the operation as not proven, so the installed freeze had to be released and a new one emitted,
  // applied and proven from the start. Nothing differed.
  // Expected: a read-only proof request is repeated a bounded number of times (it writes nothing; the freeze blocks
  // writers; the freeze is proven again at the end). If it still fails, the reason and the record say "interrupted": an
  // operator-applied freeze stays usable with the same operation id. A reply that shows a difference is "not proven",
  // whatever was repeated before it.
  const work = copyWork(base, 'w-proof-retry'), local = await target(), seen = observed(local.db), inject = {target: {db: seen.db}};
  assert.equal((await call(['manifest', '--work-dir', work])).exitCode, 0);
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal'], {inject})).exitCode, 0);
  assert.equal((await call(['auth-seed', '--work-dir', work], {inject})).output.status, 'seeded');
  assert.equal((await call(['import', '--work-dir', work], {inject})).exitCode, 0);
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import'], {inject})).exitCode, 0);
  const snapshot = () => call(['status', '--work-dir', work]).then(r => r.output.snapshots[0]);
  const write = () => local.db.prepare("UPDATE public__category_art SET source=source WHERE game_key='apex'").run();

  // One lost reply: the same request is sent again and the copy is proven.
  seen.state.failReads = 1;
  const once = await call(['verify', '--work-dir', work], {inject});
  assert.deepEqual([once.exitCode, once.output.status, once.output.proofRetries, seen.state.failedReads], [0, 'verified', 1, 1], JSON.stringify(once.output));
  assert.equal(json(work, once.output.artifact).result.readRetries, 1);

  // No reply at all, tool-installed freeze: the freeze is released and the operation is closed as interrupted, not as "not proven".
  seen.state.failReads = 99; seen.state.failedReads = 0;
  let printed = transcript.length;
  const lost = await call(['verify', '--work-dir', work], {inject});
  seen.state.failReads = 0;
  assert.deepEqual([lost.exitCode, lost.output.status, lost.output.released, seen.state.failedReads], [1, 'failed', true, 3], JSON.stringify(lost.output));
  assert.match(lost.output.reason, /proof was interrupted/);
  assert.doesNotMatch(lost.output.reason, /does not match|not proven/);
  assert.equal(json(work, lost.output.detail).outcome, 'interrupted');
  assert.equal(/verified/i.test(transcript.slice(printed).join('\n')), false);
  await write();
  assert.deepEqual((await snapshot()).verifications.map(v => v.state).sort(), ['interrupted', 'verified']);

  // No reply at all, operator-applied freeze: nothing is closed. The freeze stays installed and the same operation is proven on the next run.
  const frozen = await call(['freeze', '--work-dir', work, '--emit-sql']);
  assert.equal(frozen.exitCode, 0, JSON.stringify(frozen.output));
  const operation = frozen.output.operationId;
  await applyFiles(join(work, 'freeze', operation), local.db);
  seen.state.failReads = 99;
  const stopped = await call(['verify', '--work-dir', work, '--operation-id', operation], {inject});
  seen.state.failReads = 0;
  assert.deepEqual([stopped.exitCode, stopped.output.status, stopped.output.released, stopped.output.operationId], [1, 'stopped', false, operation], JSON.stringify(stopped.output));
  assert.match(stopped.output.reason, /proof was interrupted.*same operation id/);
  assert.equal(existsSync(join(work, 'verify', operation, 'failed.json')), false);
  await assert.rejects(write(), /copy frozen/);
  assert.equal((await snapshot()).verifications.find(v => v.operationId === operation).state, 'unfinished');
  const resumed = await call(['verify', '--work-dir', work, '--operation-id', operation], {inject});
  assert.deepEqual([resumed.exitCode, resumed.output.status, resumed.output.operationId, resumed.output.proofRetries], [0, 'verified', operation, 0], JSON.stringify(resumed.output));
  assert.equal(ledger(work, 'target').filter(entry => entry.step === 'verify' && entry.operationId === operation && entry.status === 'interrupted').length, 1);
  assert.equal((await call(['release', '--work-dir', work, '--emit-sql', '--operation-id', operation])).exitCode, 0);
  await applyFiles(join(work, 'release', operation), local.db);

  // A real difference is still "not proven", also when a reply was lost on the way to it.
  await local.db.prepare("UPDATE public__category_art SET box_art_url='changed after import' WHERE game_key='apex'").run();
  seen.state.failReads = 1;
  const differing = await call(['verify', '--work-dir', work], {inject});
  assert.deepEqual([differing.exitCode, differing.output.status, differing.output.released, seen.state.failReads], [1, 'failed', true, 0], JSON.stringify(differing.output));
  assert.match(differing.output.reason, /not proven: the target does not match the manifest/);
  assert.equal(json(work, differing.output.detail).outcome, 'not-proven');
});

test('stdout and stderr carry counts, hashes and catalog names only', {skip}, () => {
  const printed = transcript.join('\n');
  assert.ok(transcript.length > 60);
  for (const secret of [PASSWORD, url, `127.0.0.1:${port}`, 'c'.repeat(64), ROW, '雪', 'synthetic-local-only', 'copy-user', '9007199254740993', 'injected:']) assert.equal(printed.includes(secret), false, 'printed: ' + secret.slice(0, 6));
  // Raw causes are kept, privately, for the operator.
  const records = readdirSync(join(root, 'w-faults', 'errors')).map(name => readFileSync(join(root, 'w-faults', 'errors', name), 'utf8'));
  assert.ok(records.some(record => record.includes('injected: acknowledgement lost')));
  for (const work of readdirSync(root).filter(name => name.startsWith('w-'))) assert.ok(walk(join(root, work)).every(file => (mode(file) & 0o077) === 0), work);
});

/*
 * Bounded memory at real size. Gated: it moves a few hundred MB through local
 * PostgreSQL and local D1. Run with COPY_RUN_LARGE=1. Every step runs as its own
 * process under --max-old-space-size=512; a preload records peak heap and RSS.
 */
test('a copy of at least 200 MB of payload runs end to end with each step limited to a 512 MB heap', {skip: skip || (process.env.COPY_RUN_LARGE === '1' ? false : 'set COPY_RUN_LARGE=1 to run the large copy'), timeout: 3_600_000}, async t => {
  const big = mkdtempSync((existsSync('/private/tmp') ? '/private/tmp' : tmpdir()) + '/copy-run-large-');
  let bigStarted = false, source;
  try {
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const bigPort = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    pgRun('initdb', ['-D', big + '/pg', '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
    pgRun('pg_ctl', ['-D', big + '/pg', '-l', big + '/postgres.log', '-o', `-h 127.0.0.1 -p ${bigPort} -k ${big}`, '-w', 'start']);
    bigStarted = true;
    source = postgres({host: '127.0.0.1', port: bigPort, database: 'postgres', username: 'postgres', max: 1, prepare: false, onnotice: () => {}});
    await createSource(source);
    // Shaped like the real source: long stream descriptions, many small viewer samples, chat JSON,
    // clips, and inline subtitle tracks up to 585 KB of JSON. Generated on the server.
    await source.unsafe(`INSERT INTO auth.users(id,email_confirmed_at) VALUES('${id(1)}',now()),('${id(8)}',now())`);
    await source.unsafe(`INSERT INTO public.channel(id,slug,display_name,primary_platform,review_status) SELECT ('00000000-0000-4000-8000-'||lpad((1000+g)::text,12,'0'))::uuid,'large-ch-'||g,'大規模 チャンネル '||g,'youtube','approved' FROM generate_series(0,49) g`);
    await source.unsafe(`INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at) SELECT ('00000000-0000-4000-9000-'||lpad(g::text,12,'0'))::uuid,('00000000-0000-4000-8000-'||lpad((1000+g%50)::text,12,'0'))::uuid,CASE WHEN g%2=0 THEN 'youtube' ELSE 'twitch' END::platform,'large-video-'||g,'配信タイトル '||g||' '||md5(g::text),repeat('説明文 description '||md5(g::text)||' ',150),'ended',timestamptz '2026-01-01 00:00:00.000001+00'+g*interval '61.000001 seconds' FROM generate_series(1,14000) g`);
    await source.unsafe(`INSERT INTO public.stream_viewer_snapshot(stream_id,sampled_at,viewers) SELECT ('00000000-0000-4000-9000-'||lpad((1+g%14000)::text,12,'0'))::uuid,timestamptz '2026-02-01 00:00:00+00'+g*interval '1.000003 seconds',g%5000 FROM generate_series(1,300000) g`);
    await source.unsafe(`INSERT INTO public.chat_event(id,stream_id,action_id,event_type,author_channel_id,author_display_name,message,amount_micros,currency,ts_emitted,raw_json) SELECT ('00000000-0000-4000-a000-'||lpad(g::text,12,'0'))::uuid,('00000000-0000-4000-9000-'||lpad((1+g%14000)::text,12,'0'))::uuid,'action-'||g,'superchat','UC'||md5(g::text),'視聴者 '||g,'ありがとう '||g,g*1000000::bigint,'JPY',timestamptz '2026-03-01 00:00:00+00'+g*interval '2.5 seconds',jsonb_build_object('id',g,'big',9007199254740993,'text',repeat('スーパーチャット '||md5(g::text)||' ',18)) FROM generate_series(1,40000) g`);
    await source.unsafe(`INSERT INTO public.clip_channel(id,platform_channel_id,display_name) SELECT ('00000000-0000-4000-b000-'||lpad(g::text,12,'0'))::uuid,'clip-channel-'||g,'切り抜き '||g FROM generate_series(1,20) g`);
    await source.unsafe(`INSERT INTO public.clip_video(id,clip_channel_id,platform_video_id,title,description,view_count) SELECT ('00000000-0000-4000-c000-'||lpad(g::text,12,'0'))::uuid,('00000000-0000-4000-b000-'||lpad((1+g%20)::text,12,'0'))::uuid,'clip-'||g,'切り抜き動画 '||g,repeat('clip description '||g||' ',8),g::bigint*1000 FROM generate_series(1,20000) g`);
    await source.unsafe(`INSERT INTO public.subtitle_track(platform,platform_video_id,target_lang,source_lang,model,cues) SELECT 'youtube','large-video-'||g,'zh-Hant','ja','model-a',(SELECT jsonb_agg(jsonb_build_object('start',c*1000,'end',c*1000+900,'text','字幕 テキスト '||md5((g*100000+c)::text))) FROM generate_series(1,CASE WHEN g<=10 THEN 7800 ELSE 700 END) c) FROM generate_series(1,40) g`);
    const largestTrack = Number((await source.unsafe(`SELECT max(octet_length(cues::text))::text AS n FROM public.subtitle_track`))[0].n);
    const rows = await countRows(source);

    const preload = join(big, 'measure.mjs'), steps = [];
    writeFileSync(preload, "import {writeFileSync} from 'node:fs';import {getHeapStatistics} from 'node:v8';let peak=0;const sample=()=>{peak=Math.max(peak,getHeapStatistics().used_heap_size);};setInterval(sample,25).unref();process.on('exit',()=>{sample();writeFileSync(process.env.COPY_RUN_MEASURE,JSON.stringify({maxRssKiB:process.resourceUsage().maxRSS,peakHeapBytes:peak}));});\n");
    const work = join(big, 'work'), env = {D1_COPY_SOURCE_URL: `postgres://postgres:${PASSWORD}@127.0.0.1:${bigPort}/postgres`};
    const step = (name, args) => {
      const measure = join(big, name + '.measure.json'), started = Date.now();
      const r = spawnSync(process.execPath, ['--max-old-space-size=512', '--import', pathToFileURL(preload).href, cli, ...args], {encoding: 'utf8', env: {PATH: process.env.PATH, ...env, COPY_RUN_MEASURE: measure}, timeout: 3_000_000, maxBuffer: 16 * 1024 * 1024});
      transcript.push(r.stdout, r.stderr);
      assert.equal(r.status, 0, name + ': ' + (r.stderr || r.stdout).slice(0, 2000));
      const out = JSON.parse(r.stdout), memory = JSON.parse(readFileSync(measure, 'utf8'));
      steps.push({step: name, elapsedMs: Date.now() - started, maxRssMiB: Math.round(memory.maxRssKiB / 1024), peakHeapMiB: Math.round(memory.peakHeapBytes / 1048576)});
      return out;
    };
    const plan = step('plan', ['plan', '--rehearsal', '--work-dir', work, '--page-bytes', '1048576']);
    assert.ok(plan.payloadBytes >= 200_000_000, 'at least 200 MB of payload: ' + plan.payloadBytes);
    const exported = step('export', ['export', '--work-dir', work, '--snapshot-id', 'large', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(plan.requiredBudgetBytes)]);
    assert.equal(exported.payloadBytes, plan.payloadBytes);
    const manifest = step('manifest', ['manifest', '--work-dir', work, '--allow-incomplete-for-rehearsal']);
    const manifestFileBytes = statSync(join(work, 'manifest/large/manifest.json')).size;
    step('schema', ['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal']);
    step('auth-seed', ['auth-seed', '--work-dir', work]);
    const imported = step('import', ['import', '--work-dir', work]);
    assert.deepEqual([imported.status, imported.rows, imported.chunks], ['imported', rows, manifest.chunks]);
    step('schema-post-import', ['schema', '--work-dir', work, '--allow-incomplete-for-rehearsal', '--apply-rehearsal', '--post-import']);
    const verified = step('verify', ['verify', '--work-dir', work]);
    assert.deepEqual([verified.status, verified.applicationRows, verified.pagesVerified], ['verified', rows, manifest.pages]);
    step('status', ['status', '--work-dir', work]);
    for (const s of steps) assert.ok(s.peakHeapMiB < 512, s.step);
    const mb = exported.payloadBytes / 1e6;
    t.diagnostic(JSON.stringify({measured: 'large copy, every step under --max-old-space-size=512, 1 MiB pages', rows, payloadBytes: exported.payloadBytes, largestSubtitleTrackBytes: largestTrack, sourceBytes: exported.sourceBytes, pages: exported.pages, chunks: manifest.chunks, manifestFileBytes, steps,
      import: {calls: imported.calls, rowsRead: imported.rowsRead, rowsWritten: imported.rowsWritten, sizeAfter: imported.sizeAfter, readsPerMB: Math.round(imported.rowsRead / mb), writesPerMB: Math.round(imported.rowsWritten / mb)},
      verify: {proofCalls: verified.proofCalls, statements: verified.statements, rowsRead: verified.rowsRead, proofRowsRead: verified.proofRowsRead, rowsWritten: verified.rowsWritten, readsPerMB: Math.round(verified.rowsRead / mb), proofReadsPerMB: Math.round(verified.proofRowsRead / mb), callsPerMB: +(verified.proofCalls / mb).toFixed(2)}}));
  } finally {
    await source?.end({timeout: 2});
    if (bigStarted) pgRun('pg_ctl', ['-D', big + '/pg', '-m', 'immediate', '-w', 'stop']);
    rmSync(big, {recursive: true, force: true});
  }
});
