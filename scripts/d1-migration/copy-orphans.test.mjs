/**
 * Historical orphans in the full copy (owner decision 2026-10-01: treat as
 * deleted). Real local PostgreSQL 17 source, real local workerd D1, the
 * operator tool's own commands. Synthetic data only; no hosted call.
 *
 * Failure modes recorded before the implementation:
 * - a profile whose Auth user no longer exists, or any of its account rows,
 *   reaching the target (it would also fail the D1 identity foreign key);
 * - the orphan's Auth UUID left without a terminal barrier, so a delayed
 *   callback could recreate the account;
 * - the seed requiring the unapplied Auth outbox (`d1_auth_bridge`), which the
 *   owner decided not to install;
 * - orphan Auth or profile UUIDs printed, or written into the copy manifest or
 *   the verification result (counts only there; the UUIDs stay in one private
 *   snapshot artifact, bound to the manifest by hash);
 * - verification passing while an orphan profile or its rows exist in the target;
 * - a profile whose Auth user exists but is unconfirmed or soft-deleted being
 *   silently treated as an orphan (that is not the decided case: refused).
 */
import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createContract} from './transfer.mjs';
import {dependencyOrder} from './copy-manifest.mjs';
import {authIdentityChildTables} from './auth-identity-schema.mjs';
import {run} from './copy-run.mjs';
import {openWorkDir} from './copy-run-workdir.mjs';
import {openRehearsalTarget} from './copy-run-target.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json', import.meta.url))), contract = createContract(catalog);
const postgres = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('postgres');
const tools = createRequire(createRequire(new URL('../../apps/web/package.json', import.meta.url)).resolve('wrangler/package.json'));
const pgBin = ['/opt/homebrew/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin'].find(path => existsSync(path + '/initdb'));
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0'), q = s => '"' + s.replaceAll('"', '""') + '"';
const SOURCE_ID = id(10), NAMESPACE = 'copy-orphans-local';
// Confirmed Auth users U1 (profile P1) and U2 (no profile); U3 exists but is unconfirmed (no profile).
// Orphans: profiles PO1 (with account data) and PO2 whose Auth users O1/O2 no longer exist.
const U1 = id(1), U2 = id(2), U3 = id(3), O1 = id(11), O2 = id(12), P1 = id(31), PO1 = id(21), PO2 = id(22), P3 = id(33);
const PRIVATE = [O1, O2, PO1, PO2];
const skip = !pgBin ? 'Local PostgreSQL 17 required; there is no hosted fallback' : false;
const mode = path => statSync(path).mode & 0o777;
let root, pg, url, started = false, expectedRows = 0, orphanRows = 0;
const transcript = [];
const pgRun = (name, args) => { const r = spawnSync(pgBin + '/' + name, args, {encoding: 'utf8', env: {PATH: process.env.PATH, TMPDIR: tmpdir(), LC_ALL: 'C', LANG: 'C'}, timeout: 60000}); assert.equal(r.status, 0, r.stderr || r.stdout); };
const call = async args => { const r = await run(args, {env: {D1_COPY_SOURCE_URL: url}}); transcript.push(JSON.stringify(r.output)); return r; };

async function account(tx, user, n) {
  await tx.unsafe('INSERT INTO public.user_role_assignment(user_id,role) VALUES($1::text::uuid,\'moderator\')', [user]);
  await tx.unsafe('INSERT INTO public.user_favorite(user_id,channel_id) VALUES($1::text::uuid,$2::text::uuid)', [user, id(41)]);
  await tx.unsafe('INSERT INTO public.user_music_preference(user_id) VALUES($1::text::uuid)', [user]);
  await tx.unsafe('INSERT INTO public.stream_note(id,user_id,stream_id,body) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid,$4)', [id(500 + n), user, id(42), '非公開メモ ' + n]);
  await tx.unsafe('INSERT INTO public.listening_event(id,user_id) VALUES($1::text::uuid,$2::text::uuid)', [id(510 + n), user]);
  await tx.unsafe('INSERT INTO public.user_clip_favorite(user_id,clip_video_id) VALUES($1::text::uuid,$2::text::uuid)', [user, id(44)]);
  await tx.unsafe("INSERT INTO public.user_playlist(id,user_id,playlist_type,name) VALUES($1::text::uuid,$2::text::uuid,'stream','private')", [id(520 + n), user]);
  await tx.unsafe('INSERT INTO public.user_playlist_item(id,playlist_id,stream_id) VALUES($1::text::uuid,$2::text::uuid,$3::text::uuid)', [id(530 + n), id(520 + n), id(42)]);
  return 8;
}

before(async () => {
  if (skip) return;
  root = mkdtempSync((existsSync('/private/tmp') ? '/private/tmp' : tmpdir()) + '/copy-orphans-');
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  pgRun('initdb', ['-D', root + '/pg', '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8']);
  pgRun('pg_ctl', ['-D', root + '/pg', '-l', root + '/postgres.log', '-o', `-h 127.0.0.1 -p ${port} -k ${root}`, '-w', 'start']);
  started = true;
  url = `postgres://postgres:orphans@127.0.0.1:${port}/postgres`;
  pg = postgres({host: '127.0.0.1', port, database: 'postgres', username: 'postgres', max: 1, prepare: false, onnotice: () => {}});
  // Supabase-shaped auth.users (the columns the seed reads); deliberately no d1_auth_bridge outbox.
  await pg.unsafe('CREATE SCHEMA cursor_review;CREATE SCHEMA subtitle_runner_api;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY,email_confirmed_at timestamptz,phone_confirmed_at timestamptz,deleted_at timestamptz,last_sign_in_at timestamptz)');
  await pg.unsafe(readFileSync(new URL('../../packages/db/migrations/0100_reject_wrong_kamito_account.sql', import.meta.url), 'utf8').match(/CREATE OR REPLACE FUNCTION public\.is_blocked_kamito_account_url[\s\S]*?\$function\$;/)[0]);
  for (const e of catalog.enums) await pg.unsafe('CREATE TYPE ' + q(e.schema) + '.' + q(e.name) + ' AS ENUM(' + e.labels.map(x => "'" + x.replaceAll("'", "''") + "'").join(',') + ')');
  for (const key of dependencyOrder(catalog).tables) {
    const table = catalog.tables.find(x => x.schema + '.' + x.name === key), defs = table.columns.map(c => q(c.name) + ' ' + c.type + (c.nullable ? '' : ' NOT NULL') + (c.default ? ' DEFAULT ' + c.default : ''));
    for (const c of table.constraints.filter(c => ['p', 'u', 'c', 'f'].includes(c.kind))) defs.push('CONSTRAINT ' + q(c.name) + ' ' + c.definition);
    await pg.unsafe('CREATE TABLE ' + q(table.schema) + '.' + q(table.name) + '(' + defs.join(',') + ')');
  }
  await pg.unsafe("INSERT INTO auth.users(id,email_confirmed_at,last_sign_in_at) VALUES($1::text::uuid,'2026-09-01T00:00:00Z','2026-09-30T00:00:00Z'),($2::text::uuid,'2026-09-02T00:00:00Z',NULL)", [U1, U2]);
  await pg.unsafe('INSERT INTO auth.users(id) VALUES($1::text::uuid)', [U3]);
  await pg.unsafe("INSERT INTO public.channel(id,slug,display_name,primary_platform,review_status) VALUES($1::text::uuid,'orphan-shared','共有 Café','youtube','approved')", [id(41)]);
  await pg.unsafe("INSERT INTO public.stream(id,channel_id,platform,platform_video_id,title,status) VALUES($1::text::uuid,$2::text::uuid,'youtube','orphan-video','共有配信 🎵','ended')", [id(42), id(41)]);
  await pg.unsafe("INSERT INTO public.clip_channel(id,platform_channel_id) VALUES($1::text::uuid,'orphan-clip-channel')", [id(43)]);
  await pg.unsafe("INSERT INTO public.clip_video(id,clip_channel_id,platform_video_id,title) VALUES($1::text::uuid,$2::text::uuid,'orphan-clip','切り抜き')", [id(44), id(43)]);
  await pg.unsafe("INSERT INTO public.user_profile(id,supabase_user_id,username,display_name) VALUES($1::text::uuid,$2::text::uuid,'normal-user','通常')", [P1, U1]);
  await account(pg, P1, 1);
  // Legacy orphans predate migration 0065's (NOT VALID) cascade: written here with FK triggers off.
  await pg.begin(async tx => {
    await tx.unsafe('SET LOCAL session_replication_role = replica');
    await tx.unsafe("INSERT INTO public.user_profile(id,supabase_user_id,username,display_name) VALUES($1::text::uuid,$2::text::uuid,'orphan-one','孤立 一'),($3::text::uuid,$4::text::uuid,'orphan-two','孤立 二')", [PO1, O1, PO2, O2]);
  });
  orphanRows = 2 + await account(pg, PO1, 2);
  let total = 0;
  for (const table of contract.tables) total += Number((await pg.unsafe(`SELECT count(*)::text n FROM ${q(table.key.split('.')[0])}.${q(table.key.split('.').slice(1).join('.'))}`))[0].n);
  expectedRows = total - orphanRows;
  assert.equal((await pg.unsafe("SELECT count(*)::int n FROM public.user_profile p WHERE NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p.supabase_user_id)"))[0].n, 2);
});
after(async () => {
  await pg?.end({timeout: 2});
  if (started) pgRun('pg_ctl', ['-D', root + '/pg', '-m', 'immediate', '-w', 'stop']);
  if (root) rmSync(root, {recursive: true, force: true});
});

test('the seed and export need no Auth outbox; a profile of an existing unconfirmed Auth user is refused, not tombstoned', {skip}, async () => {
  assert.equal((await pg.unsafe("SELECT to_regnamespace('d1_auth_bridge') IS NULL AS absent"))[0].absent, true);
  const work = join(root, 'w-unconfirmed');
  const planned = await call(['plan', '--rehearsal', '--work-dir', work]);
  assert.equal(planned.exitCode, 0, JSON.stringify(planned.output));
  await pg.unsafe("INSERT INTO public.user_profile(id,supabase_user_id,username,display_name) VALUES($1::text::uuid,$2::text::uuid,'unconfirmed','未確認')", [P3, U3]);
  try {
    // Inside the export snapshot (after a clean plan) ...
    const exported = await call(['export', '--work-dir', work, '--snapshot-id', 'u1', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--max-source-bytes', String(planned.output.requiredBudgetBytes)]);
    assert.equal(exported.exitCode, 1);assert.match(exported.output.reason, /unconfirmed or soft-deleted/);assert.equal(exported.output.snapshotState, 'failed');
    assert.equal(existsSync(join(work, 'snapshots/u1/pages')), false);
    // ... and already at plan time.
    const refused = await call(['plan', '--rehearsal', '--work-dir', work]);
    assert.equal(refused.exitCode, 1);assert.equal(refused.output.code, 'auth-unconfirmed-profile');
  } finally { await pg.unsafe('DELETE FROM public.user_profile WHERE id=$1::text::uuid', [P3]); }
});

test('orphan profiles and their rows are excluded, their Auth UUIDs tombstoned, and verification proves it', {skip}, async t => {
  const work = join(root, 'w-orphans');
  const plan = await call(['plan', '--rehearsal', '--work-dir', work]);
  assert.equal(plan.exitCode, 0, JSON.stringify(plan.output));
  assert.deepEqual([plan.output.identities, plan.output.events, plan.output.orphanProfiles, plan.output.rows], [2, 0, 2, expectedRows]);
  const exported = await call(['export', '--work-dir', work, '--snapshot-id', 'orphans', '--source-id', SOURCE_ID, '--namespace', NAMESPACE, '--generation', id(20), '--max-source-bytes', String(plan.output.requiredBudgetBytes)]);
  assert.equal(exported.exitCode, 0, JSON.stringify(exported.output));
  assert.deepEqual([exported.output.identities, exported.output.events, exported.output.orphanProfiles, exported.output.rows], [2, 0, 2, expectedRows]);
  assert.equal(exported.output.payloadBytes, plan.output.payloadBytes, 'the plan measured exactly the filtered export');
  const snapshotDir = join(work, 'snapshots/orphans'), orphanFile = join(snapshotDir, 'auth-orphans.json');
  assert.equal(mode(orphanFile), 0o600);
  const orphanDoc = JSON.parse(readFileSync(orphanFile, 'utf8'));
  assert.deepEqual(orphanDoc.orphans, [{authId: O1, profileId: PO1}, {authId: O2, profileId: PO2}]);
  for (const name of ['COMPLETE.json', 'auth-manifest.json']) for (const value of PRIVATE) assert.equal(readFileSync(join(snapshotDir, name), 'utf8').includes(value), false, name);
  // No exported page holds an orphan profile or any of its rows.
  for (const directory of readdirSync(join(snapshotDir, 'pages'))) for (const file of readdirSync(join(snapshotDir, 'pages', directory))) {
    const text = readFileSync(join(snapshotDir, 'pages', directory, file), 'utf8');
    for (const value of [PO1, PO2, O1, O2, id(522)]) assert.equal(text.includes(value), false, directory + '/' + file);
  }

  const manifest = await call(['manifest', '--work-dir', work]);
  assert.equal(manifest.exitCode, 0, JSON.stringify(manifest.output));
  assert.deepEqual([manifest.output.excludedProfiles, manifest.output.tombstonedAuthIds, manifest.output.rows], [2, 2, expectedRows]);
  const document = readFileSync(join(work, 'manifest/orphans/manifest.json'), 'utf8');
  for (const value of PRIVATE) assert.equal(document.includes(value), false, 'manifest holds counts only');
  const parsed = JSON.parse(document);
  assert.equal(parsed.orphans.excludedProfiles, 2);assert.equal(parsed.orphans.tombstonedAuthIds, 2);assert.match(parsed.orphans.setHash, /^[a-f0-9]{64}$/);

  const schema = await call(['schema', '--work-dir', work, '--apply-rehearsal']);
  assert.equal(schema.exitCode, 0, JSON.stringify(schema.output));
  assert.deepEqual([schema.output.mode, schema.output.runtimeReady], ['complete', true]);
  const seeded = await call(['auth-seed', '--work-dir', work]);
  assert.equal(seeded.exitCode, 0, JSON.stringify(seeded.output));
  assert.deepEqual([seeded.output.status, seeded.output.identities, seeded.output.orphanTombstones], ['seeded', 2, 2]);
  const again = await call(['auth-seed', '--work-dir', work]);
  assert.deepEqual([again.exitCode, again.output.status, again.output.orphanTombstones], [0, 'already-seeded', 2]);
  const imported = await call(['import', '--work-dir', work]);
  assert.equal(imported.exitCode, 0, JSON.stringify(imported.output));
  assert.deepEqual([imported.output.status, imported.output.rows, imported.output.phase], ['imported', expectedRows, 'identity-ready']);
  assert.equal((await call(['schema', '--work-dir', work, '--apply-rehearsal', '--post-import'])).exitCode, 0);
  const verified = await call(['verify', '--work-dir', work]);
  assert.equal(verified.exitCode, 0, JSON.stringify(verified.output));
  assert.deepEqual([verified.output.verification, verified.output.applicationRows, verified.output.excludedProfiles, verified.output.tombstonedAuthIds], ['application-copy-verified', expectedRows, 2, 2]);
  const record = readFileSync(join(work, verified.output.artifact), 'utf8');
  for (const value of PRIVATE) assert.equal(record.includes(value), false, 'verification result holds counts only');
  assert.deepEqual([JSON.parse(record).result.excludedProfiles, JSON.parse(record).result.tombstonedAuthIds], [2, 2]);

  // The target, read directly.
  const bundle = await tools('esbuild').build({stdin: {resolveDir: repo, contents: "export {createD1CallbackProfileStore} from './apps/web/lib/auth/d1-profile-store.ts';"}, bundle: true, write: false, format: 'esm', platform: 'node', nodePaths: [repo + 'packages/db/node_modules', repo + 'apps/web/node_modules']});
  const scratch = mkdtempSync(join(root, 'callback-'));writeFileSync(join(scratch, 'callback.mjs'), bundle.outputFiles[0].text);
  const {createD1CallbackProfileStore} = await import(pathToFileURL(join(scratch, 'callback.mjs')));
  let workDir = openWorkDir(work), local = await openRehearsalTarget(workDir);
  try {
    const n = async (sql, ...values) => (await local.db.prepare(sql).bind(...values).first()).n;
    assert.equal(await n('SELECT count(*) n FROM public__user_profile WHERE id IN (?,?) OR supabase_user_id IN (?,?)', PO1, PO2, O1, O2), 0);
    for (const table of authIdentityChildTables) {
      assert.equal(await n(`SELECT count(*) n FROM public__${table} WHERE user_id=?`, PO1), 0, table);
    }
    assert.equal(await n('SELECT count(*) n FROM public__user_playlist_item WHERE id=?', id(532)), 0);
    assert.equal(await n('SELECT count(*) n FROM app_auth_identity_tombstone WHERE auth_id IN (?,?) AND profile_id IS NULL', O1, O2), 2);
    assert.deepEqual((await local.db.prepare('SELECT id FROM app_auth_identity ORDER BY id').all()).results.map(x => x.id), [U1, U2]);
    // The normal account and shared rows are intact.
    assert.equal(await n('SELECT count(*) n FROM public__user_profile WHERE id=? AND supabase_user_id=?', P1, U1), 1);
    for (const table of ['user_role_assignment', 'user_favorite', 'user_music_preference', 'stream_note', 'listening_event', 'user_clip_favorite', 'user_playlist']) assert.equal(await n(`SELECT count(*) n FROM public__${table} WHERE user_id=?`, P1), 1, table);
    assert.equal(await n('SELECT count(*) n FROM public__user_playlist_item WHERE id=?', id(531)), 1);
    assert.equal(await n('SELECT (SELECT count(*) FROM public__channel)+(SELECT count(*) FROM public__stream)+(SELECT count(*) FROM public__clip_video) n'), 3);
    // A delayed callback for an orphan's Auth UUID is refused and leaves nothing behind.
    await assert.rejects(createD1CallbackProfileStore(local.db, O1).insert({supabaseUserId: O1, username: 'late-orphan', displayName: '遅延'}));
    await assert.rejects(local.db.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(O2).run(), /permanently deleted/);
    assert.equal(await n('SELECT count(*) n FROM app_auth_identity WHERE id IN (?,?)', O1, O2), 0);
    assert.equal(await n("SELECT count(*) n FROM public__user_profile WHERE username='late-orphan'"), 0);
    // Plant an orphan's profile (under a new identity) and one of its account rows.
    await local.db.batch([
      local.db.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(id(99)),
      local.db.prepare("INSERT INTO public__user_profile(id,supabase_user_id,username,display_name) VALUES(?,?,'planted','植え込み')").bind(PO1, id(99)),
      local.db.prepare("INSERT INTO public__stream_note(id,user_id,stream_id,body) VALUES(?,?,?,'planted')").bind(id(502), PO1, id(42)),
    ]);
  } finally { await local.close(); workDir.release(); }
  const planted = await call(['verify', '--work-dir', work]);
  assert.equal(planted.exitCode, 1);assert.match(planted.output.reason, /not proven/);
  const records = readdirSync(join(work, 'errors')).map(name => readFileSync(join(work, 'errors', name), 'utf8'));
  assert.ok(records.some(text => /orphan/i.test(text)), 'the historical-orphan proof is what fails');
  t.diagnostic(JSON.stringify({measured: 'orphan rehearsal', rows: expectedRows, orphanRowsExcluded: orphanRows, excludedProfiles: 2, tombstones: 2,
    authSeed: {calls: seeded.output.calls, rowsRead: seeded.output.rowsRead, rowsWritten: seeded.output.rowsWritten},
    verify: {statements: verified.output.statements, proofRowsRead: verified.output.proofRowsRead}}));
});

test('stdout carries counts only: no orphan Auth or profile UUID is printed', {skip}, () => {
  const printed = transcript.join('\n');
  assert.ok(transcript.length >= 10);
  for (const value of PRIVATE) assert.equal(printed.includes(value), false);
});
