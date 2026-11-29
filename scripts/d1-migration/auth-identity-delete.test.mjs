/**
 * Operator command `tsukimi-worker auth-identity-delete` through the real worker
 * entry point, the signed remote protocol and local workerd D1. Synthetic data
 * only; every other outbound request and any PostgreSQL access fails.
 *
 * Failure modes recorded before the implementation:
 * - selected under PostgreSQL (unset or explicit backend) -> refused before any
 *   storage or network access; the PostgreSQL runbook procedure stays the path;
 * - malformed, repeated or missing arguments -> refused before any query;
 * - a profile UUID that is not the Auth UUID's profile, `none` while a profile
 *   exists, or an unknown profile -> refused with no write;
 * - a committed deletion whose acknowledgement is lost -> the command does not
 *   retry; it names the exact rerun; the rerun reconciles through findDeletion
 *   with the original command and writes nothing;
 * - a second operation id for an already deleted Auth UUID -> refused, no write;
 * - the deletion removes exactly the target account's rows: another account
 *   and shared channel/stream/clip data survive;
 * - (review round 1, #7) an ordinary active account (1,000 listening events
 *   and one favorite) must be deleted, not refused by a descendant bound;
 * - an account above the single-batch bound (uncapped watch history or block
 *   lists) is sealed by the same command and drained in bounded steps to zero;
 *   a lost drain acknowledgement is not retried and the exact rerun resumes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract} from './transfer.mjs';
import {d1BridgeSocket} from './worker-cli-d1-bridge.mjs';
import {authIdentityChildTables} from './auth-identity-schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const secret='d'.repeat(64),origin='https://d1.fixture',hash=createContract(catalog).hash,namespace='delete-fixture';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
// Three accounts: A and C are deleted by the command, B must survive untouched.
const A={auth:id(201),profile:id(301),n:1},B={auth:id(202),profile:id(302),n:2},C={auth:id(203),profile:id(303),n:3};
// R: the reviewer's ordinary account. D and E: above the 25,000-row single-batch bound.
const R={auth:id(205),profile:id(305),n:5},D={auth:id(206),profile:id(306),n:6},E={auth:id(207),profile:id(307),n:7};
const seq=n=>JSON.stringify(Array(n).fill(0));

test('auth-identity-delete: native operator barrier through the real worker CLI',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-auth-delete-'),children=[];let mf,bridge;
 const usage={calls:0,reads:0,writes:0,bytes:0,deletionBatches:0,drainSteps:0},control={loseDeletion:false,loseDrain:false};
 try{
  const script=(await tools('esbuild').build({stdin:{resolveDir:root,contents:"import {handleRemoteD1Request} from './packages/db/src/d1/remote-handler.ts';export default {fetch:handleRemoteD1Request};"},bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].text;
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'auth-delete',modules:true,script,compatibilityDate:'2026-09-01',d1Databases:{APP_DB:'auth-delete-local'},bindings:{D1_WORKER_ENABLED:'1',D1_WORKER_ORIGIN:origin,D1_WORKER_NAMESPACE:namespace,D1_WORKER_SECRET:secret}}]}),telemetry:{enabled:false}});
  const db=await mf.getD1Database('APP_DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
  await db.prepare('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY,snapshot_id TEXT,catalog_hash TEXT)').run();
  await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind('fixture',hash).run();
  for(const table of ['public__youtube_status_control','public__external_live_control','cursor_review__config'])await db.prepare('INSERT INTO '+table+'(id)VALUES(1)').run();
  for(const bucket of ['capabilities','snapshots','corrections','rows'])await db.prepare("INSERT INTO public__grok_correction_budget(bucket,hour_start,day_start)VALUES(?,strftime('%Y-%m-%dT%H:00:00.000000Z','now'),date('now'))").bind(bucket).run();

  const put=async(name,values)=>{const keys=Object.keys(values);await db.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>values[k])).run();};
  const count=async(table,where,...values)=>(await db.prepare('SELECT count(*) n FROM '+table+' WHERE '+where).bind(...values).first()).n;
  await put('channel',{id:id(401),slug:'delete-shared',display_name:'共有 チャンネル',primary_platform:'youtube'});
  await put('stream',{id:id(402),channel_id:id(401),platform:'youtube',platform_video_id:'delete_stream',title:'共有配信',status:'ended'});
  await put('clip_channel',{id:id(403),platform_channel_id:'delete_clip_channel'});
  await put('clip_video',{id:id(404),clip_channel_id:id(403),platform_video_id:'delete_clip_video',title:'切り抜き'});
  // Every direct account family plus a playlist item: thirteen descendants per account.
  for(const account of [A,B,C]){
   const user=account.profile,n=account.n;
   await db.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(account.auth).run();
   await put('user_profile',{id:user,supabase_user_id:account.auth,username:'delete-user-'+n,display_name:'利用者 '+n});
   await put('user_role_assignment',{user_id:user,role:'moderator'});await put('user_favorite',{user_id:user,channel_id:id(401)});await put('user_music_preference',{user_id:user});
   await put('stream_note',{user_id:user,stream_id:id(402),body:'private note '+n});await put('stream_watch_progress',{user_id:user,stream_id:id(402)});
   await put('subtitle_cue_feedback',{user_id:user,platform:'youtube',platform_video_id:'delete_stream',target_lang:'ja',track_revision:id(600+n),source_lang:'en',model:'fixture',cue_start_ms:0,cue_end_ms:100,source_text:'hello',translated_text:'こんにちは',reason:'translation'});
   await put('user_feedback',{user_id:user,category:'bug',body:'private'});await put('listening_event',{user_id:user});
   await put('user_clip_favorite',{user_id:user,clip_video_id:id(404)});await put('user_clip_block',{user_id:user,clip_video_id:id(404)});await put('user_clip_channel_block',{user_id:user,clip_channel_id:id(403)});
   await put('user_playlist',{id:id(500+n),user_id:user,playlist_type:'stream',name:'Private'});await put('user_playlist_item',{playlist_id:id(500+n),stream_id:id(402)});
  }
  await db.prepare("INSERT INTO public__clip_channel(id,platform_channel_id) SELECT printf('00000000-0000-4000-b000-%012d',key),'bulk_cc_'||key FROM json_each(?)").bind(seq(26000)).run();
  for(const account of [R,D,E]){
   await db.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(account.auth).run();
   await put('user_profile',{id:account.profile,supabase_user_id:account.auth,username:'delete-user-'+account.n,display_name:'利用者 '+account.n});
  }
  await db.prepare('INSERT INTO public__listening_event(user_id) SELECT ? FROM json_each(?)').bind(R.profile,seq(1000)).run();await put('user_favorite',{user_id:R.profile,channel_id:id(401)});
  for(const account of [D,E])await db.prepare("INSERT INTO public__user_clip_channel_block(user_id,clip_channel_id) SELECT ?,printf('00000000-0000-4000-b000-%012d',key) FROM json_each(?)").bind(account.profile,seq(26000)).run();
  await put('stream_watch_progress',{user_id:D.profile,stream_id:id(402)});await put('user_feedback',{user_id:D.profile,category:'bug',body:'private'});
  const accountRows=async account=>{let total=await count('public__user_profile','id=?',account.profile);for(const table of authIdentityChildTables)total+=await count('public__'+table,'user_id=?',account.profile);return total+await count('public__user_playlist_item','playlist_id=?',id(500+account.n));};
  const shared=async()=>[await count('public__channel','id=?',id(401)),await count('public__stream','id=?',id(402)),await count('public__clip_channel','id=?',id(403)),await count('public__clip_video','id=?',id(404))];
  assert.equal(await accountRows(A),14);assert.equal(await accountRows(B),14);assert.equal(await accountRows(C),14);

  bridge=http.createServer(async(req,res)=>{
   try{
    usage.calls++;const parts=[];for await(const b of req)parts.push(b);const body=Buffer.concat(parts);
    const deletion=body.toString('utf8').includes('INSERT INTO app_auth_identity_tombstone');if(deletion)usage.deletionBatches++;
    const drain=body.toString('utf8').includes('UPDATE app_auth_identity_drain');if(drain)usage.drainSteps++;
    const response=await mf.dispatchFetch(origin+'/api/internal/d1',{method:'POST',headers:req.headers,body});const text=await response.text();
    usage.bytes+=Buffer.byteLength(text);for(const r of JSON.parse(text).result??[]){usage.reads+=r?.meta?.rows_read??0;usage.writes+=r?.meta?.rows_written??0;}
    // The deletion committed in D1; only its acknowledgement is lost on the way back.
    if(deletion&&control.loseDeletion){control.loseDeletion=false;res.writeHead(502,{'content-type':'text/plain'});res.end('acknowledgement lost');return;}
    if(drain&&control.loseDrain){control.loseDrain=false;res.writeHead(502,{'content-type':'text/plain'});res.end('acknowledgement lost');return;}
    res.writeHead(response.status,{'content-type':'application/json'});res.end(text);
   }catch{res.writeHead(500);res.end('fixture error');}
  });
  await new Promise(r=>bridge.listen(0,'127.0.0.1',r));
  // D1 reaches the bridge only through the worker's dedicated agent (worker-cli-d1-bridge.mjs).
  writeFileSync(dir+'/preload.mjs',`globalThis.fetch=url=>{throw Error(String(url)===${JSON.stringify(origin+'/api/internal/d1')}?'D1 request outside the dedicated keep-alive agent':'FORBIDDEN NETWORK');};`);
  const built=await tools('esbuild').build({entryPoints:[root+'apps/worker/src/index.ts'],bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],banner:{js:"import{createRequire}from'node:module';const require=createRequire(import.meta.url);"},plugins:[{name:'no-postgres',setup(b){b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:"export function db(){throw Error('FORBIDDEN_POSTGRES');}export function workerDatabaseStatus(){throw Error('FORBIDDEN_POSTGRES_STATUS');}export async function closeDb(){}"}));}},d1BridgeSocket(bridge.address().port)]});
  writeFileSync(dir+'/cli.mjs',built.outputFiles[0].text);
  const environment={PATH:process.env.PATH,SENTRY_DSN:'',WORKER_DATABASE_BACKEND:'d1',D1_WORKER_URL:origin+'/api/internal/d1',D1_WORKER_NAMESPACE:namespace,D1_WORKER_SECRET:secret,D1_IMPORT_SNAPSHOT_ID:'fixture'};
  const launch=(args,extra={})=>new Promise((resolve,reject)=>{
   const before={...usage},child=spawn(process.execPath,['--import',dir+'/preload.mjs',dir+'/cli.mjs','auth-identity-delete',...args],{env:{...environment,...extra},stdio:['ignore','pipe','pipe']});children.push(child);
   let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
   const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('CLI timeout'));},15000);
   child.once('error',reject);child.once('exit',code=>{clearTimeout(timer);resolve({code,stdout,stderr,delta:Object.fromEntries(Object.keys(usage).map(k=>[k,usage[k]-before[k]])),report:(stdout.split('\n').map(l=>{try{return JSON.parse(l)}catch{return null}}).find(x=>x?.authIdentityDeletion)??null)?.authIdentityDeletion??null});});
  });
  const args=(account,profile=account.profile,op=id(900+account.n))=>['--auth-id',account.auth,'--profile-id',profile??'none','--operation-id',op];

  await t.test('PostgreSQL backend refuses before any storage or network access',async()=>{
   for(const backend of [undefined,'postgres']){
    const r=await launch(args(A),{WORKER_DATABASE_BACKEND:backend});
    assert.equal(r.code,1,r.stderr);assert.match(r.stderr,/native D1 backend/);assert.equal(r.delta.calls,0);
    assert.doesNotMatch(r.stderr,/FORBIDDEN_POSTGRES|FORBIDDEN NETWORK/);assert.equal(r.report,null);
   }
   assert.equal(await accountRows(A),14);
  });

  await t.test('malformed, repeated or missing arguments refuse before any query',async()=>{
   for(const bad of [
    ['--auth-id',A.auth,'--profile-id',A.profile],
    ['--auth-id','not-a-uuid','--profile-id',A.profile,'--operation-id',id(901)],
    ['--auth-id',A.auth,'--profile-id','someone','--operation-id',id(901)],
    ['--auth-id',A.auth,'--auth-id',A.auth,'--profile-id',A.profile,'--operation-id',id(901)],
    [...args(A),'--force'],
    ['--auth-id','ABCDEF00-0000-4000-8000-000000000201','--profile-id',A.profile,'--operation-id',id(901)],
   ]){const r=await launch(bad);assert.equal(r.code,1,bad.join(' '));assert.equal(r.delta.calls,0,bad.join(' '));assert.match(r.stderr,/argument/i);}
  });

  await t.test('a mismatched or incomplete profile/Auth pair is refused with no write',async()=>{
   for(const [label,argv] of [['other profile',args(A,B.profile)],['none while a profile exists',args(A,null)],['unknown profile',args(A,id(399))]]){
    const r=await launch(argv);
    assert.equal(r.code,1,label);assert.match(r.stderr,/refused/i,label);assert.match(r.stderr,/nothing was written/,label);
    assert.equal(r.delta.writes,0,label);assert.equal(r.delta.deletionBatches,0,label);assert.equal(r.report,null,label);
   }
   assert.equal(await accountRows(A),14);assert.equal(await accountRows(B),14);assert.equal(await count('app_auth_identity_tombstone','1=1'),0);
  });

  await t.test('deletes exactly the target account; another account and shared rows survive',async()=>{
   const r=await launch(args(C));
   assert.equal(r.code,0,r.stderr);assert.equal(r.report.status,'deleted');
   assert.deepEqual([r.report.authId,r.report.profileId,r.report.operationId],[C.auth,C.profile,id(903)]);assert.match(r.report.deletedAt,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
   assert.match(r.report.next,/Supabase Auth user/);assert.equal(r.delta.deletionBatches,1);
   assert.equal(await accountRows(C),0);assert.equal(await count('app_auth_identity','id=?',C.auth),0);assert.equal(await count('app_auth_identity_tombstone','auth_id=? AND profile_id=? AND operation_id=?',C.auth,C.profile,id(903)),1);
   assert.equal(await accountRows(A),14);assert.equal(await accountRows(B),14);assert.deepEqual(await shared(),[1,1,1,1]);
   assert.ok(r.delta.calls<=4,'initialize, reconcile read, preflight read, one atomic deletion: '+r.delta.calls);
   t.diagnostic(JSON.stringify({measured:'one auth-identity-delete command, 13 descendants',calls:r.delta.calls,rowsRead:r.delta.reads,rowsWritten:r.delta.writes,responseBytes:r.delta.bytes}));
   // A delayed callback for the deleted Auth UUID cannot recreate the identity.
   await assert.rejects(db.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(C.auth).run(),/permanently deleted/);
   const again=await launch(args(C));
   assert.equal(again.code,0,again.stderr);assert.equal(again.report.status,'already-deleted');assert.equal(again.report.deletedAt,r.report.deletedAt);
   assert.equal(again.delta.writes,0);assert.equal(again.delta.deletionBatches,0);
   t.diagnostic(JSON.stringify({measured:'exact rerun of a settled deletion',calls:again.delta.calls,rowsRead:again.delta.reads,rowsWritten:again.delta.writes}));
  });

  await t.test('a lost acknowledgement is not retried and the exact rerun reconciles with no second write',async()=>{
   control.loseDeletion=true;
   const lost=await launch(args(A));
   assert.equal(lost.code,1,lost.stdout);assert.equal(lost.delta.deletionBatches,1,'exactly one deletion batch, never retried');
   assert.match(lost.stderr,/outcome is unknown/);assert.match(lost.stderr,/Do not retry/i);
   assert.ok(lost.stderr.includes(`auth-identity-delete --auth-id ${A.auth} --profile-id ${A.profile} --operation-id ${id(901)}`),'names the exact rerun');
   assert.equal(lost.report,null);
   // The batch committed in D1 although the operator saw no acknowledgement.
   assert.equal(await count('app_auth_identity_tombstone','auth_id=?',A.auth),1);assert.equal(await accountRows(A),0);
   const rerun=await launch(args(A));
   assert.equal(rerun.code,0,rerun.stderr);assert.equal(rerun.report.status,'already-deleted');assert.equal(rerun.report.operationId,id(901));
   assert.equal(rerun.delta.deletionBatches,0);assert.equal(rerun.delta.writes,0);
   assert.equal(await accountRows(B),14);assert.deepEqual(await shared(),[1,1,1,1]);
  });

  await t.test('a different operation for an already deleted Auth UUID is refused with no write',async()=>{
   for(const argv of [args(C,C.profile,id(999)),args(C,null,id(903))]){
    const r=await launch(argv);
    assert.equal(r.code,1);assert.match(r.stderr,/conflict/i);assert.equal(r.delta.writes,0);assert.equal(r.delta.deletionBatches,0);
   }
   assert.equal(await count('app_auth_identity_tombstone','auth_id=?',C.auth),1);
  });

  await t.test('reviewer boundary: 1,000 listening events and one favorite are deleted by one command in one batch',async()=>{
   const r=await launch(args(R));
   assert.equal(r.code,0,r.stderr);assert.equal(r.report.status,'deleted');assert.equal(r.report.drainSteps,0);
   assert.equal(r.delta.deletionBatches,1);assert.equal(r.delta.drainSteps,0);assert.ok(r.delta.calls<=4,String(r.delta.calls));
   assert.equal(await accountRows(R),0);assert.equal(await count('app_auth_identity','id=?',R.auth),0);assert.equal(await accountRows(B),14);
   t.diagnostic(JSON.stringify({measured:'auth-identity-delete, 1,000 history + 1 favorite',calls:r.delta.calls,rowsRead:r.delta.reads,rowsWritten:r.delta.writes,responseBytes:r.delta.bytes}));
  });

  await t.test('an account above the single-batch bound: the same command seals it, drains it in bounded steps and reports once',async()=>{
   const started=performance.now(),r=await launch(args(D)),ms=Math.round(performance.now()-started);
   assert.equal(r.code,0,r.stderr);assert.equal(r.report.status,'deleted');assert.deepEqual([r.report.authId,r.report.profileId,r.report.operationId],[D.auth,D.profile,id(906)]);
   assert.equal(r.delta.deletionBatches,1);assert.ok(r.report.drainSteps>=6,'26,002 rows in 5,000-row steps: '+r.report.drainSteps);assert.equal(r.delta.drainSteps,r.report.drainSteps);
   assert.equal(r.delta.calls,4+r.report.drainSteps,'initialize, reconcile, preflight, seal, then one call per step');assert.match(r.report.next,/Supabase Auth user/);
   assert.equal(await accountRows(D),0);assert.equal(await count('public__user_profile','supabase_user_id=?',D.auth),0);assert.equal(await count('app_auth_identity_drain','auth_id=?',D.auth),0);
   assert.equal(await count('app_auth_identity_tombstone','auth_id=? AND profile_id=? AND operation_id=?',D.auth,D.profile,id(906)),1);
   assert.equal(await accountRows(B),14);assert.deepEqual(await shared(),[1,1,1,1]);assert.ok(await accountRows(E)>26000,'the other large account is untouched');
   t.diagnostic(JSON.stringify({measured:'auth-identity-delete, 26,002-row account (seal + drain)',calls:r.delta.calls,drainSteps:r.report.drainSteps,rowsRead:r.delta.reads,rowsWritten:r.delta.writes,responseBytes:r.delta.bytes,wallMs:ms}));
   const again=await launch(args(D));
   assert.equal(again.code,0,again.stderr);assert.equal(again.report.status,'already-deleted');assert.equal(again.report.drainSteps,0);assert.equal(again.delta.writes,0);assert.equal(again.delta.drainSteps,0);
  });

  await t.test('a lost drain acknowledgement is not retried and the exact rerun resumes the drain to zero',async()=>{
   control.loseDrain=true;
   const lost=await launch(args(E));
   assert.equal(lost.code,1,lost.stdout);assert.equal(lost.delta.deletionBatches,1);assert.equal(lost.delta.drainSteps,1,'the lost step is never retried');
   assert.match(lost.stderr,/outcome is unknown/);assert.match(lost.stderr,/Do not retry/i);assert.match(lost.stderr,/do not delete the Supabase Auth user/i);
   assert.ok(lost.stderr.includes(`auth-identity-delete --auth-id ${E.auth} --profile-id ${E.profile} --operation-id ${id(907)}`),'names the exact rerun');assert.equal(lost.report,null);
   // Sealed: barrier settled, no profile for the Auth UUID, rows still draining.
   assert.equal(await count('app_auth_identity_tombstone','auth_id=?',E.auth),1);assert.equal(await count('public__user_profile','supabase_user_id=?',E.auth),0);assert.ok(await accountRows(E)>0);
   const rerun=await launch(args(E));
   assert.equal(rerun.code,0,rerun.stderr);assert.equal(rerun.report.status,'deleted');assert.equal(rerun.delta.deletionBatches,0,'no second barrier');assert.ok(rerun.report.drainSteps>=1);
   assert.equal(await accountRows(E),0);assert.equal(await count('app_auth_identity_drain','auth_id=?',E.auth),0);assert.equal(await accountRows(B),14);
  });

  await t.test('an Auth UUID that never reached the application is barred with profile none',async()=>{
   const never={auth:id(204),n:4},r=await launch(args(never,null));
   assert.equal(r.code,0,r.stderr);assert.equal(r.report.status,'deleted');assert.equal(r.report.profileId,null);
   await assert.rejects(db.prepare('INSERT INTO app_auth_identity(id) VALUES(?)').bind(never.auth).run(),/permanently deleted/);
   assert.equal(await accountRows(B),14);
  });
  t.diagnostic(JSON.stringify({totals:usage,providerCalls:0,postgresCalls:0}));
 }finally{
  for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
  bridge?.closeAllConnections();if(bridge)await new Promise(r=>bridge.close(r));await mf?.dispose();rmSync(dir,{recursive:true,force:true});
 }
});
