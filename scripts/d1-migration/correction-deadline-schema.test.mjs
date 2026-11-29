import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const root=new URL('../../',import.meta.url).pathname;
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
// The shipped TypeScript sources, bundled as they run: the shared fence constants
// (packages/db/src/d1/correction-deadline.ts) and the production D1 bridge.
async function load(){
 const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {createRemoteD1,remoteD1Failure} from './packages/db/src/d1/remote.ts';export {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export * from './packages/db/src/d1/correction-deadline.ts';"},bundle:true,write:false,format:'esm',platform:'node'});
 const dir=mkdtempSync(tmpdir()+'/d1-correction-fence-');writeFileSync(dir+'/bridge.mjs',code.outputFiles[0].text);
 return {dir,module:await import(pathToFileURL(dir+'/bridge.mjs'))};
}
const local=name=>{const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');return new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name,modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:name}}]}),telemetry:{enabled:false}});};
const A='0b0e0f4c-5d1a-4c2b-9a8e-7f6d5c4b3a21',B='1c1f104d-6e2b-4d3c-8b9f-80e7d6c5b4a3';

test('the corrections fence rolls back a whole batch run after its deadline or for a replaced or released owner, and renews the lease it passes',async()=>{
 const {dir,module:m}=await load();
 assert.equal(m.CORRECTION_FENCE_SQL,'INSERT INTO app_correction_fence(deadline_ms,owner) VALUES(?1,?2)');assert.equal(m.CORRECTION_BEGIN_SQL,undefined);
 assert.equal(m.CORRECTION_WRITER_STALE_MS,300_000);
 const {correctionDeadlineSchemaStatements,correctionDeadlineReadback,correctionWriterSeed}=await import('./correction-deadline-schema.mjs');
 const mf=local('correction-fence-local');
 try{
  const d1=await mf.getD1Database('DB'),count=async table=>(await d1.prepare(`SELECT count(*) n FROM ${table}`).first()).n;
  const row=async()=>await d1.prepare('SELECT owner,claimed_ms FROM app_correction_writer WHERE id=1').first();
  const owner=async()=>(await d1.prepare(m.CORRECTION_WRITER_OWNER_SQL).first())?.owner??null;
  const fence=(deadline,who)=>d1.prepare(m.CORRECTION_FENCE_SQL).bind(deadline,who);
  const fenced=(who,...statements)=>d1.batch([...statements,fence(Date.now()+60_000,who)]);
  const takeover=who=>fenced(who,d1.prepare(m.CORRECTION_WRITER_TAKEOVER_SQL).bind(who,m.CORRECTION_WRITER_STALE_MS));
  await d1.prepare('CREATE TABLE t(x INTEGER)').run();
  // Additive and idempotent: applying it twice is a no-op. No barrier on shared tables, no marker.
  for(let i=0;i<2;i++)for(const s of correctionDeadlineSchemaStatements)await d1.prepare(s.sql).run();
  assert.deepEqual(JSON.parse((await d1.prepare(correctionDeadlineReadback).first()).installed),{app_correction_writer:1,app_correction_writer_revoked:1,app_correction_fence:1,app_correction_fence_check:1,app_correction_fence_check_current:1});
  // Unseeded: nothing fenced commits and no takeover takes.
  await assert.rejects(fenced(A,d1.prepare('INSERT INTO t VALUES(0)')),/correction_writer_not_owner/);
  await assert.rejects(takeover(A),/correction_writer_not_owner/);assert.equal(await owner(),null);
  // The seed is idempotent and released, so the first taker gets it.
  for(let i=0;i<2;i++)await d1.prepare(correctionWriterSeed).run();assert.equal(await owner(),'seed');
  await takeover(A);assert.equal(await owner(),A);
  const now=Date.now();
  // A batch run after its deadline rolls back entirely, including the statements before the fence.
  await assert.rejects(d1.batch([d1.prepare('INSERT INTO t VALUES(1)'),fence(now-1,A)]),/correction_deadline_passed/);
  assert.equal(await count('t'),0);
  // Before its deadline, for the current owner, it commits, and renews the owner's lease.
  await d1.prepare('UPDATE app_correction_writer SET claimed_ms=1').run();
  const out=await d1.batch([d1.prepare('INSERT INTO t VALUES(2)'),fence(now+60_000,A)]);
  assert.equal(out.length,2);assert.equal(await count('t'),1);assert.ok((await row()).claimed_ms>=now-1000,'a passing fence renews the lease');
  for(const bad of[null,'9999999999999',1.5e15+0.5])await assert.rejects(d1.batch([d1.prepare('INSERT INTO t VALUES(3)'),fence(bad,A)]),/correction_deadline_passed/);
  for(const bad of[null,5,'probe','released',A.toUpperCase()])await assert.rejects(d1.batch([d1.prepare('INSERT INTO t VALUES(3)'),fence(now+60_000,bad)]),/correction_writer_not_owner/);
  assert.equal(await count('t'),1);
  // A healthy owner keeps the lease: another process cannot take it over, and renews only its own.
  await assert.rejects(takeover(B),/correction_writer_not_owner/);assert.equal(await owner(),A);
  await fenced(A,d1.prepare(m.CORRECTION_WRITER_RENEW_SQL).bind(A));
  await assert.rejects(fenced(B,d1.prepare(m.CORRECTION_WRITER_RENEW_SQL).bind(B)),/correction_writer_not_owner/);
  // A release (on shutdown, a failed startup or a clean close) revokes the releasing process and hands its lease over
  // in one batch: the next taker gets it at once, and the releasing process's late batches are refused even before
  // anyone takes over. The revocation is durable (#1497 rounds 3-6): no claim of a released process can take the
  // lease, whatever D1 runs it after the release and whatever the row holds then.
  const release=who=>d1.batch(m.correctionWriterReleaseStatements(d1,who));
  const C='cccccccc-0000-4000-8000-000000000003',D='dddddddd-0000-4000-8000-000000000004';
  await release(C);assert.equal(await owner(),A); // never another process's live lease, only C's own claims
  await assert.rejects(takeover(C),/correction_writer_not_owner/);
  await release(A);assert.deepEqual(await row(),{owner:'released',claimed_ms:0});
  await assert.rejects(fenced(A,d1.prepare('INSERT INTO t VALUES(4)')),/correction_writer_not_owner/);
  // A claim of the releasing process that D1 runs after the release (its local call gave up) takes nothing...
  await assert.rejects(takeover(A),/correction_writer_not_owner/);
  // ...nor does one of a process that released without ever holding the lease (an unknown startup claim).
  await assert.rejects(takeover(C),/correction_writer_not_owner/);assert.deepEqual(await row(),{owner:'released',claimed_ms:0});
  await takeover(B);assert.equal(await owner(),B);
  await assert.rejects(fenced(A,d1.prepare('INSERT INTO t VALUES(4)')),/correction_writer_not_owner/);
  // An owner that stopped renewing is taken over once its lease is stale.
  await d1.prepare('UPDATE app_correction_writer SET claimed_ms=claimed_ms-?1').bind(m.CORRECTION_WRITER_STALE_MS+1000).run();
  await takeover(D);assert.equal(await owner(),D);
  // Revocations outlive any claim's fence window (at most 60 s) and are pruned after an hour by the next release.
  assert.equal(await count('app_correction_writer_revoked'),2); // C and A
  await d1.prepare('UPDATE app_correction_writer_revoked SET revoked_ms=revoked_ms-3600001 WHERE owner IN(?1,?2)').bind(A,C).run();
  await release(D);assert.deepEqual((await d1.prepare('SELECT owner FROM app_correction_writer_revoked').all()).results.map(r=>r.owner),[D]);
  assert.equal(await count('t'),1);assert.equal(await count('app_correction_fence'),0);assert.equal(await count('app_correction_writer'),1);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});

test('across the production D1 bridge: the fence is checked before D1 runs anything, and refusals cross as fixed codes',async()=>{
 const {dir,module:bridge}=await load();
 assert.equal(bridge.CORRECTION_DEADLINE_MAX_WINDOW_MS,60_000);
 const {correctionDeadlineSchemaStatements,correctionWriterSeed}=await import('./correction-deadline-schema.mjs');
 const mf=local('correction-fence-bridge');
 try{
  const d1=await mf.getD1Database('DB');for(const s of correctionDeadlineSchemaStatements)await d1.prepare(s.sql).run();await d1.prepare(correctionWriterSeed).run();await d1.prepare('CREATE TABLE t(x INTEGER)').run();
  const secret='c'.repeat(64),namespace='correction-deadline',origin='https://staging.vspodex.app';
  const env={APP_DB:{prepare:sql=>d1.prepare(sql),batch:statements=>d1.batch(statements)},D1_WORKER_ENABLED:'1',D1_WORKER_SECRET:secret,D1_WORKER_ORIGIN:origin,D1_WORKER_NAMESPACE:namespace};
  const remote=bridge.createRemoteD1({url:origin+'/api/internal/d1',namespace,secret,fetch:async(input,init)=>bridge.handleRemoteD1Request(new Request(input,init),env)});
  const fence=(...params)=>remote.prepare(bridge.CORRECTION_FENCE_SQL).bind(...params);
  const refused=async(statements,check)=>{try{await remote.batch(statements);assert.fail('expected a refusal');}catch(e){check(bridge.remoteD1Failure(e));}};
  await remote.batch([remote.prepare(bridge.CORRECTION_WRITER_TAKEOVER_SQL).bind(A,bridge.CORRECTION_WRITER_STALE_MS),fence(Date.now()+40_000,A)]);
  // Definite rollbacks cross the bridge as fixed diagnostic codes, not transport faults.
  await refused([remote.prepare('INSERT INTO t VALUES(1)'),fence(1,A)],f=>assert.equal(f?.code,'correction_deadline_passed'));
  await refused([remote.prepare('INSERT INTO t VALUES(1)'),fence(Date.now()+40_000,B)],f=>assert.equal(f?.code,'correction_writer_not_owner'));
  // Within the window, for the owner, it commits; other producers' batches are untouched.
  await remote.batch([remote.prepare('INSERT INTO t VALUES(2)'),fence(Date.now()+40_000,A)]);
  await remote.batch([remote.prepare('INSERT INTO t VALUES(5)')]);
  // Release is one plain statement.
  await remote.batch(bridge.correctionWriterReleaseStatements(remote,A));
  await refused([remote.prepare('INSERT INTO t VALUES(6)'),fence(Date.now()+40_000,A)],f=>assert.equal(f?.code,'correction_writer_not_owner'));
  // Refused before D1 runs anything: a deadline beyond the signed issue time plus the window, or a malformed deadline or owner.
  const now=Date.now();
  for(const params of[[now+10*60_000,A],['9999999999999',A],[now+40_000,'Not An Owner'],[now+40_000,5],[now+40_000,'x'.repeat(65)],[now+40_000]])
   await refused([remote.prepare('INSERT INTO t VALUES(3)'),fence(...params)],f=>{assert.equal(f?.httpStatus,400);assert.equal(f?.code,null);});
  assert.deepEqual((await d1.prepare('SELECT x FROM t ORDER BY x').all()).results,[{x:2},{x:5}]);
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});

test('the migration replaces an older fence trigger, and the readback checks the installed text',async()=>{
 const {dir,module:m}=await load();
 const {correctionDeadlineSchemaStatements,correctionDeadlineReadback,correctionWriterSeed}=await import('./correction-deadline-schema.mjs');
 const mf=local('correction-fence-upgrade');
 try{
  const d1=await mf.getD1Database('DB');
  // An earlier round's trigger: both refusals, but no lease renewal.
  await d1.prepare('CREATE TABLE app_correction_writer(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,claimed_ms INTEGER NOT NULL)').run();
  await d1.prepare('CREATE VIEW app_correction_fence(deadline_ms,owner) AS SELECT NULL,NULL WHERE 0').run();
  await d1.prepare("CREATE TRIGGER app_correction_fence_check INSTEAD OF INSERT ON app_correction_fence BEGIN SELECT RAISE(ABORT,'correction_deadline_passed') WHERE NEW.deadline_ms<CAST(unixepoch('subsec')*1000 AS INTEGER); SELECT RAISE(ABORT,'correction_writer_not_owner') WHERE NEW.owner IS NOT (SELECT owner FROM app_correction_writer WHERE id=1);END").run();
  assert.equal(JSON.parse((await d1.prepare(correctionDeadlineReadback).first()).installed).app_correction_fence_check_current,0);
  for(const s of correctionDeadlineSchemaStatements)await d1.prepare(s.sql).run();
  assert.equal(JSON.parse((await d1.prepare(correctionDeadlineReadback).first()).installed).app_correction_fence_check_current,1);
  await d1.prepare(correctionWriterSeed).run();
  await d1.batch([d1.prepare(m.CORRECTION_WRITER_TAKEOVER_SQL).bind(A,m.CORRECTION_WRITER_STALE_MS),d1.prepare(m.CORRECTION_FENCE_SQL).bind(Date.now()+60_000,A)]);
  await d1.prepare('UPDATE app_correction_writer SET claimed_ms=1').run();
  await d1.batch([d1.prepare('SELECT 1'),d1.prepare(m.CORRECTION_FENCE_SQL).bind(Date.now()+60_000,A)]);
  assert.ok((await d1.prepare('SELECT claimed_ms FROM app_correction_writer').first()).claimed_ms>1,'the replaced trigger renews the lease');
 }finally{await mf.dispose();rmSync(dir,{recursive:true,force:true});}
});
