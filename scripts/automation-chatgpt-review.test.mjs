import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { runReview, runReviewCli, adaptInstructions, RUNTIME_PIN, ReviewDriverError } from './automation-chatgpt-review.mjs';

const root = mkdtempSync(join(tmpdir(), 'chatgpt-review-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
const release = fileURLToPath(new URL('../docs/automations/grok-second-pass/releases/d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8/', import.meta.url));
const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const batch = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const stream = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const now = Date.parse('2026-10-04T12:00:00Z');
const claim = { status: 'claimed', batch_id: batch, stream_ids: [stream], lease_until: '2026-10-04T12:30:00+00:00' };
let sequence = 0;
const env = mode => ({ PATH: '/synthetic/bin', DATABASE_URL: `postgresql://${mode === 'batch' ? 'cursor_batch_reviewer' : 'grok_second_pass'}.project:secret%24value%60private@db.example.test:6543/postgres?sslmode=require`, REVIEW_MODE: 'report-only', PGSERVICE: 'wrong-service', PGHOSTADDR: '127.0.0.2', PGPASSWORD: 'inherited-private' });
function fixture({ mode = 'batch', result = claim, role, sourceDirectory = release, processResult, tools = true } = {}) {
  const calls = [];
  const expected = mode === 'batch' ? 'cursor_batch_reviewer' : 'grok_second_pass';
  const options = { mode, sourceDirectory, destinationRoot: join(root, 'installed-' + sequence++), environment: env(mode), now: () => now, randomUUID: () => owner,
    spawn(command, args, settings) {
      calls.push({ command, args, settings });
      if (args[0] === '--version') {
        if (!tools) return { status: 1, stderr: 'secret$private\npostgresql://private' };
        return { status: 0, stdout: command === 'psql' ? 'psql (PostgreSQL) 17.4\n' : command === 'python3' ? 'Python 3.12.3\n' : 'Google Chrome 138.0.1.1\n' };
      }
      return processResult ?? { status: 0, stdout: JSON.stringify({ current_user: role ?? expected, session_user: role ?? expected, ...(settings.input.includes('claim_ready') ? { result } : {}) }) + '\n' };
    } };
  return { calls, options };
}
const dbCalls = calls => calls.filter(call => call.command === 'psql' && call.args[0] !== '--version');

// Round2 failure plan: output can fail synchronously or asynchronously AFTER
// a committed claim. Preserve owner/unknown exit3, no second claim or finish,
// no secret/native error details, and never consume a partial artifact.
test('post-claim sync/async stdout failures retain unknown owner without replay',async()=>{
  for(const style of ['sync','async']){
    let attempts=0,diagnostic='';
    const stdout=new Writable({write(_chunk,_encoding,callback){callback(new Error('private disk ENOSPC'));}});
    if(style==='sync')stdout.write=()=>{throw new Error('private disk ENOSPC');};
    const stderr=new Writable({write(chunk,_encoding,callback){diagnostic+=chunk.toString();callback();}});
    const code=await runReviewCli({args:['--mode','batch'],environment:{},stdout,stderr,
      prepare(){attempts++;return {protocol:'tsukimi-chatgpt-review-driver/v1',status:'claimed',owner_id:owner,instructions:'trusted synthetic instructions'};}});
    assert.equal(code,3);assert.equal(attempts,1);
    const failure=JSON.parse(diagnostic);assert.equal(failure.outcome,'unknown');assert.equal(failure.owner_id,owner);assert.equal(failure.retry,false);
    assert.equal(Object.hasOwn(failure,'instructions'),false);assert.ok(!diagnostic.includes('private'));assert.ok(!diagnostic.includes('ENOSPC'));
  }
});

test('local preflight verifies the immutable runtime/tools without needing credentials or database work', () => {
  const { calls, options } = fixture(); delete options.environment.DATABASE_URL;
  const receipt = runReview({ ...options, action: 'preflight' });
  assert.equal(receipt.status, 'local_ready');
  assert.equal(receipt.runtime_manifest_sha256, RUNTIME_PIN);
  assert.equal(receipt.database_configured, false);
  assert.equal(dbCalls(calls).length, 0);
  assert.equal(Object.hasOwn(receipt, 'instructions'), false);
  assert.equal(calls.length, 3);
});

test('runtime tampering fails before even tool probes or database claims', () => {
  const sourceDirectory = join(root, 'tampered'); cpSync(release, sourceDirectory, { recursive: true });
  writeFileSync(join(sourceDirectory, 'BATCH-LIVE.md'), 'changed');
  const { calls, options } = fixture({ sourceDirectory });
  assert.throws(() => runReview(options), error => error instanceof ReviewDriverError && error.code === 'runtime_invalid');
  assert.equal(calls.length, 0);
});

test('exact batch transport adaptation changes only the three approved paragraphs and rejects drift/duplicate anchors', () => {
  const prompt = readFileSync(join(release, 'BATCH-LIVE.md'), 'utf8').split('\n---\n').slice(1).join('\n---\n');
  const adapted = adaptInstructions(prompt, 'batch');
  assert.ok(adapted.includes('cursor_review.claim_ready'));
  assert.ok(adapted.includes('already claimed'));
  assert.ok(!adapted.includes('call cursor_review.claim_batch'));
  assert.ok(adapted.includes('Every product write MUST use one short transaction:'));
  assert.ok(adapted.includes('finish_requested_succeeded separately from finish_acknowledged'));
  assert.ok(adapted.includes('thumbnail HTTP 404 is thumbnail=blocked'));
  assert.ok(adapted.includes('The queue retains late go-live signals'));
  for (const changed of [prompt.replace('WEBHOOK-ONLY BATCH REVIEW', 'BATCH REVIEW'), prompt.replace('30 minutes from dispatch', '31 minutes from dispatch'), prompt + '\n' + prompt.split('\n\n')[0]]) {
    assert.throws(() => adaptInstructions(changed, 'batch'), /prompt_structure_invalid/);
  }
  assert.equal(adaptInstructions('scheduled text', 'scheduled'), 'scheduled text');
});

test('unavailable tools or old Node fail before database work with sanitized errors', () => {
  for (const overrides of [{ tools: false }, { nodeVersion: '22.13.0' }]) {
    const { calls, options } = fixture(overrides);
    assert.throws(() => runReview({ ...options, ...overrides }), error => {
      assert.ok(['tool_unavailable', 'node_unavailable'].includes(error.code));
      assert.ok(!JSON.stringify(error.toJSON()).includes('private'));
      return true;
    });
    assert.equal(dbCalls(calls).length, 0);
  }
});

test('wrong URL login and unsupported effective mode fail without a database request', () => {
  for (const environment of [{ ...env('batch'), DATABASE_URL: env('scheduled').DATABASE_URL }, { ...env('batch'), REVIEW_MODE: 'unsafe' }, { ...env('batch'), DATABASE_URL: 'postgresql://cursor_batch_reviewer:private@db.example.test/host%3Dother' }]) {
    const { calls, options } = fixture();
    assert.throws(() => runReview({ ...options, environment }), error => error.code === 'configuration_invalid');
    assert.equal(dbCalls(calls).length, 0);
  }
});

test('report-only connection diagnostic enforces READ ONLY, verifies exact current/session roles, and cannot claim', () => {
  const { calls, options } = fixture();
  const receipt = runReview({ ...options, action: 'diagnostic' });
  assert.equal(receipt.status, 'connection_verified');
  assert.equal(receipt.effective_mode, 'report-only');
  assert.equal(Object.hasOwn(receipt, 'instructions'), false);
  const [query] = dbCalls(calls); assert.equal(dbCalls(calls).length, 1);
  assert.match(query.settings.input, /BEGIN READ ONLY;/); assert.match(query.settings.input, /ROLLBACK;/);
  assert.ok(!query.settings.input.includes('claim_ready'));
  assert.ok(query.settings.input.includes('session_user'));
});

test('scheduled mode emits complete trusted SWEEP and owner policies after one read-only role check', () => {
  const { calls, options } = fixture({ mode: 'scheduled' });
  const receipt = runReview(options);
  assert.equal(receipt.status, 'ready'); assert.equal(receipt.expected_role, 'grok_second_pass');
  assert.ok(receipt.instructions.includes('Review every visible stream with status live or scheduled, including future schedules'));
  assert.ok(receipt.instructions.includes("write a new row's raw_name exactly as the cited evidence spells it"));
  assert.ok(receipt.instructions.includes('AI reviewers own routine editorial review'));
  assert.equal(dbCalls(calls).length, 1);
  assert.ok(!dbCalls(calls)[0].settings.input.includes('claim_ready'));
});

test('batch mode makes one atomic role-fenced claim, outputs authoritative scope/lease, and never researches or finishes', () => {
  const { calls, options } = fixture();
  const receipt = runReview(options);
  assert.equal(receipt.status, 'claimed'); assert.equal(receipt.owner_id, owner);
  assert.deepEqual(receipt.stream_ids, [stream]); assert.equal(receipt.batch_id, batch); assert.equal(receipt.lease_until, claim.lease_until);
  assert.ok(receipt.instructions.includes('already claimed'));
  const [query] = dbCalls(calls); assert.equal(dbCalls(calls).length, 1);
  assert.match(query.settings.input, /BEGIN;/); assert.match(query.settings.input, /COMMIT;/);
  assert.equal(query.settings.input.match(/cursor_review\.claim_ready/g).length, 1);
  assert.ok(query.settings.input.indexOf('session_user') < query.settings.input.indexOf('claim_ready'));
  assert.ok(!query.settings.input.includes('finish_batch'));
  assert.ok(!query.args.join(' ').includes('secret')); assert.ok(!query.args.join(' ').includes('postgresql:'));
  assert.equal(query.settings.env.PGPASSWORD, 'secret$value`private');
  assert.equal(query.settings.env.PGSERVICE, undefined); assert.equal(query.settings.env.PGHOSTADDR, undefined);
  assert.equal(query.settings.env.PGSSLMODE, 'require'); assert.equal(query.settings.env.PGOPTIONS, '');
  assert.ok(!JSON.stringify(receipt).includes('secret$value`private'));
  assert.ok(!JSON.stringify(receipt).includes('secret%24value%60private'));
});

test('IPv6 PostgreSQL URLs pass bare literals to libpq while retaining TLS, role and credential isolation', () => {
  for (const { mode, host, port, tls } of [
    { mode: 'batch', host: '::1', port: '6543', tls: 'require' },
    { mode: 'scheduled', host: '2001:db8::1', port: undefined, tls: 'verify-full' },
  ]) {
    const { calls, options } = fixture({ mode });
    const role = mode === 'batch' ? 'cursor_batch_reviewer' : 'grok_second_pass';
    options.environment.DATABASE_URL = `postgresql://${role}.project:secret%24value%60private@[${host}]${port ? ':' + port : ''}/postgres?sslmode=${tls}`;
    const receipt = runReview(options);
    assert.equal(receipt.status, mode === 'batch' ? 'claimed' : 'ready');
    assert.equal(receipt.expected_role, role);
    const [query] = dbCalls(calls); assert.equal(dbCalls(calls).length, 1);
    assert.equal(query.settings.env.PGHOST, host);
    assert.equal(query.settings.env.PGPORT, port ?? '5432');
    assert.equal(query.settings.env.PGSSLMODE, tls);
    assert.equal(query.settings.env.PGUSER, role + '.project');
    assert.equal(query.settings.env.PGPASSWORD, 'secret$value`private');
    assert.equal(query.settings.env.PGSERVICE, undefined);
    assert.equal(query.settings.env.PGHOSTADDR, undefined);
    assert.equal(query.settings.env.PGOPTIONS, '');
    assert.ok(query.settings.input.includes("current_user=:'expected_role' AND session_user=:'expected_role'"));
    assert.ok(query.args.includes('expected_role=' + role));
    assert.ok(!query.args.join(' ').includes('private'));
    assert.ok(!JSON.stringify(receipt).includes('secret$value`private'));
    assert.ok(!query.settings.input.includes('finish_batch'));
  }
});

test('unavailable batch is a quiet one-claim receipt with no review prompt or finish', () => {
  const { calls, options } = fixture({ result: { status: 'unavailable' } });
  const receipt = runReview(options); assert.equal(receipt.status, 'unavailable');
  assert.equal(Object.hasOwn(receipt, 'instructions'), false); assert.equal(dbCalls(calls).length, 1);
  assert.equal(Object.hasOwn(receipt, 'owner_id'), false);
});

test('a batch UUID array is an uncertain malformed claim without instructions, retry or automatic finish', () => {
  const { calls, options } = fixture({ result: { ...claim, batch_id: [batch] } });
  assert.throws(() => runReview(options), error => {
    assert.ok(error instanceof ReviewDriverError);
    assert.equal(error.code, 'database_receipt_invalid');
    const receipt = error.toJSON();
    assert.equal(receipt.outcome, 'unknown'); assert.equal(receipt.owner_id, owner);
    assert.equal(receipt.retry, false); assert.equal(receipt.status, 'blocked');
    assert.equal(Object.hasOwn(receipt, 'instructions'), false);
    assert.ok(!JSON.stringify(receipt).includes('secret$value`private'));
    return true;
  });
  assert.equal(dbCalls(calls).length, 1);
  assert.equal(dbCalls(calls)[0].settings.input.match(/cursor_review\.claim_ready/g).length, 1);
  assert.ok(!dbCalls(calls)[0].settings.input.includes('finish_batch'));
  assert.equal(calls.length, 4);
});

test('wrong connection identity, partial/oversized/malformed claim results are sanitized uncertain outcomes without retry', () => {
  const badClaims = [{ ...claim, stream_ids: [] }, { ...claim, stream_ids: [stream, stream] }, { ...claim, stream_ids: Array.from({ length: 65 }, (_, i) => `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`) }, { ...claim, lease_until: '2026-10-04T11:59:59Z' }, { ...claim, lease_until: '2026-10-04T14:30:00Z' }, { ...claim, secret: 'private' }, { status: 'unavailable', reason: 'private' }];
  const configurations = [...badClaims.map(result => ({ result })), { role: 'postgres' }, { processResult: { status: 1, stdout: JSON.stringify(claim), stderr: 'secret$value`private db.example.test postgresql://private' } }, { processResult: { status: 0, stdout: '{"current_user":' } }, { processResult: { status: 0, stdout: 'x'.repeat(8193) } }];
  for (const config of configurations) {
    const { calls, options } = fixture(config);
    assert.throws(() => runReview(options), error => {
      assert.equal(error.outcome, 'unknown'); assert.equal(error.owner_id, owner);
      assert.ok(!JSON.stringify(error.toJSON()).includes('private'));
      assert.equal(Object.hasOwn(error.toJSON(), 'instructions'), false);
      return true;
    });
    assert.equal(dbCalls(calls).length, 1);
  }
});

test('real CLI with fake executable tools verifies isolation, output bounds and process failures without networking', () => {
  const bin = join(root, 'fake-bin'); mkdirSync(bin);
  const state = join(root, 'process-calls.jsonl');
  const fake = `#!${process.execPath}\nimport fs from 'node:fs';\nconst args=process.argv.slice(2);if(args[0]==='--version'){console.log(process.argv[1].endsWith('psql')?'psql (PostgreSQL) 17.4':process.argv[1].endsWith('python3')?'Python 3.12.3':'Google Chrome 138.0.1.1');process.exit(0);}\nconst sql=fs.readFileSync(0,'utf8');fs.appendFileSync(${JSON.stringify(state)},JSON.stringify({args,sql,passwordInArgv:args.some(x=>x.includes('private'))})+'\\n');console.log(JSON.stringify({current_user:'cursor_batch_reviewer',session_user:'cursor_batch_reviewer',result:{status:'unavailable'}}));\n`;
  // Use CommonJS in extensionless fake executables outside this repository.
  for (const name of ['psql', 'python3', 'google-chrome-stable']) {
    writeFileSync(join(bin, name), fake.replace("import fs from 'node:fs';", "const fs=require('node:fs');")); chmodSync(join(bin, name), 0o755);
  }
  const cli = fileURLToPath(new URL('./automation-chatgpt-review.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, '--mode', 'batch'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, ...env('batch'), PATH: bin, TSUKIMI_REVIEW_RUNTIME_ROOT: join(root, 'cli-installed') }, maxBuffer: 131072 });
  assert.equal(run.status, 0, run.stderr); assert.equal(JSON.parse(run.stdout).status, 'unavailable');
  assert.ok(!run.stdout.includes('private')); assert.ok(!run.stderr.includes('private'));
  const recorded = readFileSync(state, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(recorded.length, 1); assert.equal(recorded[0].passwordInArgv, false);
  assert.ok(recorded[0].sql.includes('claim_ready'));
  const failed = spawnSync(process.execPath, [cli, '--mode', 'batch', '--unexpected'], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'private' } });
  assert.notEqual(failed.status, 0); assert.ok(!failed.stderr.includes('private'));
});
