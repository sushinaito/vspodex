import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {createContract} from './transfer.mjs';
import {correctionDeadlineSchemaStatements,correctionWriterSeed} from './correction-deadline-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const hash=createContract(catalog).hash;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const wait=async(fn,label)=>{const until=Date.now()+8000;while(!await fn()){if(Date.now()>until)throw Error('Timed out: '+label);await delay(5);}};
const token=n=>String(n).repeat(40);
const AUTH_ADMIN='https://abcdefghijklmnopqrst.supabase.co';
const UUID=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const MUTATION={table:'stream_classification',operation:'update',key:{stream_id:UUID(1)},values:{stream_type:'game'},expected:{stream_type:'other'}};
const MEMBER={stream_id:UUID(1),expected_event_id:null,expected_added_reason:null,expected_added_at:null};
const CLASSIFICATION={stream_id:UUID(1),host_revision:'a'.repeat(32),reason:'Verified synthetic evidence',expected_revision:'b'.repeat(32),value:{stream_type:'game',game_canonical:null,resolved_topic_slug:null}};
// See worker-root-plan.md for pre-implementation failure modes and quota bounds.
test('actual native daemon owns every lane, health surface and final drain without PostgreSQL',async t=>{
 const f=globalThis.__workerRoot={pg:0,logs:[],errors:[],receipts:[],timers:[],fetches:[],server:null,methods:{},order:[],calls:0,reads:0,writes:0,bytes:0,active:0};
 f.schedule=(fn,ms)=>{const task={fn,ms,cancelled:false,unref(){return this;}};f.timers.push(task);return task;};
 f.cancel=task=>{if(task&&typeof task==='object'&&'cancelled'in task)task.cancelled=true;else clearTimeout(task);};
 f.sleep=(ms,signal)=>new Promise(resolve=>{if(signal?.aborted)return resolve();signal?.addEventListener('abort',resolve,{once:true});});
 f.fetch=async(url,init)=>{f.fetches.push(String(url));if(String(url).startsWith('https://www.googleapis.com/youtube/v3/'))return Response.json({items:new URL(url).pathname.endsWith('/playlists')?[{id:new URL(url).searchParams.get('id'),snippet:{title:'Local empty playlist'}}]:[]});if(String(url).startsWith(AUTH_ADMIN+'/auth/v1/admin/users?')&&init?.method==='GET')return Response.json({users:[],aud:'authenticated'});throw Error('Unexpected provider request');};
 const dir=mkdtempSync(tmpdir()+'/d1-worker-root-');let mf,r,running,ctrl;
 const env={PORT:'0',ENABLE_CHAT_INGEST:'true',STREAM_CLASSIFY_ENABLED:'false',EXTERNAL_LIVE_PAGES_ENABLED:'1',CURSOR_REVIEW_BATCH_ENABLED:'true',PUBLIC_APP_URL:'https://offline.invalid',WEBSUB_SECRET:'fixture-websub',YOUTUBE_API_KEYS:'fixture-key123',YOUTUBE_DAILY_QUOTA_LIMIT:'60000',TWITCH_CLIENT_ID:'fixture-client',TWITCH_CLIENT_SECRET:'fixture-secret',SENTRY_DSN:'',SENTRY_CRON_MONITOR_JOB:'',GROK_CORRECTIONS_TOKEN:token(1),CURSOR_REVIEW_TOKEN:token(2),SCHEDULED_REVIEW_TOKEN:token(3)};
 try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {createAuthIdentitySync} from './packages/db/src/d1/auth-identity-sync.ts';export {createD1WorkerRuntime} from './apps/worker/src/lib/d1-worker-runtime.ts';export {runServe} from './apps/worker/src/cli/serve.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],define:{...Object.fromEntries(Object.entries(env).map(([k,v])=>['process.env.'+k,JSON.stringify(v)])),'globalThis.fetch':'globalThis.__workerRoot.fetch'},banner:{js:"import{createRequire}from'node:module';const require=createRequire(import.meta.url);const fetch=(...a)=>globalThis.__workerRoot.fetch(...a);"},plugins:[{name:'offline-daemon',setup(b){
   b.onResolve({filter:/^node:http$/},a=>a.importer.endsWith('/cli/serve.ts')?{path:'http',namespace:'fixture'}:undefined);
   b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);
   b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'fixture'}:undefined);
   b.onResolve({filter:/\/revalidate$/},a=>a.importer.includes('/apps/worker/')?{path:'revalidate',namespace:'fixture'}:undefined);
   b.onLoad({filter:/(?:cli\/serve|lib\/run-periodic)\.ts$/},a=>({loader:'ts',contents:readFileSync(a.path,'utf8').replace(/\bsetTimeout\(/g,'globalThis.__workerRoot.schedule(').replace(/\bclearTimeout\(/g,'globalThis.__workerRoot.cancel(')}));
   b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:a.path==='http'?"import http from 'node:http';export default {...http,createServer(fn){const s=http.createServer(fn);globalThis.__workerRoot.server=s;return s;}}":a.path==='db'?"export function db(){globalThis.__workerRoot.pg++;throw Error('Forbidden PostgreSQL fallback');}export function workerDatabaseStatus(){globalThis.__workerRoot.pg++;throw Error('Forbidden PG status');}export async function closeDb(){}":a.path==='revalidate'?"export {decideStreamsPush} from './apps/worker/src/lib/revalidate.ts';export async function pushRevalidate(){}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__workerRoot.logs.push({k,a:a.map(x=>x instanceof Error?x.message:x)})]));export const sleep=(ms,s)=>globalThis.__workerRoot.sleep(ms,s);"}));
  }}]});
  writeFileSync(dir+'/worker.mjs',built.outputFiles[0].text);r=await import(pathToFileURL(dir+'/worker.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'worker-root',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'worker-root-local'}}]}),telemetry:{enabled:false}});
  const db=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(s.sql).run();
  // The corrections fence and writer row are hand-applied in production, so buildSchema does not carry them.
  for(const s of correctionDeadlineSchemaStatements)await db.prepare(s.sql).run();await db.prepare(correctionWriterSeed).run();
  await db.prepare('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY,snapshot_id TEXT,catalog_hash TEXT)').run();await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind('fixture-snapshot',hash).run();
  for(const table of ['public__youtube_status_control','public__external_live_control','cursor_review__config'])await db.prepare('INSERT INTO '+table+'(id)VALUES(1)').run();
  for(const bucket of ['capabilities','snapshots','corrections','rows'])await db.prepare("INSERT INTO public__grok_correction_budget(bucket,hour_start,day_start,hour_used,day_used) VALUES(?,strftime('%Y-%m-%dT%H:00:00.000000Z','now'),date('now'),0,0)").bind(bucket).run();
  const measure=async (fn,sql)=>{f.calls++;f.active++;try{const out=await fn();for(const r of Array.isArray(out)?out:[out]){f.reads+=r.meta?.rows_read??0;f.writes+=r.meta?.rows_written??0;}f.bytes+=Buffer.byteLength(JSON.stringify(out));f.receipts.push({sql,result:out});return out;}catch(e){f.errors.push({message:e.message,sql});throw e;}finally{f.active--;}};
  const bindMap=new WeakMap();const sqlMap=new WeakMap();const wrapped=(st,sql)=>{const v={bind:(...a)=>wrapped(st.bind(...a),sql),all:()=>measure(()=>st.all(),sql),run:()=>measure(()=>st.run(),sql),raw:o=>measure(()=>st.raw(o),sql),first:c=>measure(()=>st.first(c),sql)};bindMap.set(v,st);sqlMap.set(v,sql);return v;};
  const binding={prepare:q=>wrapped(db.prepare(q),q),batch:ss=>measure(()=>db.batch(ss.map(s=>bindMap.get(s))),ss.map(s=>sqlMap.get(s)).join(";"))};
  const options={textProfile:r.POSTGRES_TEXT_PROFILE.id,catalogHash:hash,snapshotId:'fixture-snapshot',authAdmin:{origin:AUTH_ADMIN,key:'sb_secret_'+token(4)}};
  const runtime=r.createD1WorkerRuntime(binding,options);assert.equal(f.calls,0,'construction is inert');
  await t.test('missing composition and wrong import identity fail before producers',async()=>{
   await assert.rejects(r.runServe({signal:new AbortController().signal,runtime:{...runtime,clips:undefined}}),/complete native worker/);
   // The daily cleanup job must never fall back to PostgreSQL for a missing store (an aborted signal keeps a wrongly accepted runtime inert).
   await assert.rejects(r.runServe({signal:AbortSignal.abort(),runtime:{...runtime,commands:{...runtime.commands,phantomCleanup:undefined}}}),/complete phantom cleanup/);
   // So must an operator repair: a missing or PostgreSQL store would reach the stale database.
   for(const name of ['youtubeStatusMode','externalLiveControl','endAndHide','collaboratorDelete']){
    await assert.rejects(r.runServe({signal:AbortSignal.abort(),runtime:{...runtime,commands:{...runtime.commands,[name]:undefined}}}),new RegExp('complete '+name+' store'));
    await assert.rejects(r.runServe({signal:AbortSignal.abort(),runtime:{...runtime,commands:{...runtime.commands,[name]:{...runtime.commands[name],[name+'Storage']:'postgres'}}}}),new RegExp('complete '+name+' store'));
   }
   assert.equal(f.server,null);assert.equal(f.calls,0);
   const bad=r.createD1WorkerRuntime(binding,{...options,catalogHash:'0'.repeat(64)});await assert.rejects(bad.initialize(),/contract/);assert.equal(bad.databaseStatus().schemaCompatible,false);assert.equal(f.fetches.length,0);
  });
  await t.test('missing imported control state refuses startup without reinitializing counters',async()=>{
   await db.prepare('DELETE FROM public__youtube_status_control WHERE id=1').run();
   const missing=r.createD1WorkerRuntime(binding,options);
   try { await assert.rejects(missing.initialize(),/contract/);const count=f.calls;
   await assert.rejects(missing.initialize(),/contract/);assert.equal(f.calls,count,'no automatic retry');
   assert.equal(await db.prepare('SELECT count(*) n FROM public__youtube_status_control').first('n'),0);
   } finally { await db.prepare('INSERT INTO public__youtube_status_control(id)VALUES(1)').run(); }
  });
  const instrument=(object,key,name)=>{const fn=object[key].bind(object);object[key]=async(...a)=>{f.methods[name]=(f.methods[name]??0)+1;f.order.push(name+':start');try{return await fn(...a);}finally{f.order.push(name+':end');}};};
  for(const [object,key,name]of [[runtime.poll.poll,'openTick','poll'],[runtime.chat,'live','chat'],[runtime.clips,'selectPush','push'],[runtime.clips,'selectChannels','clips'],[runtime.websub,'select','websub'],[runtime.notifications,'select','notifications'],[runtime.cursor,'dispatch','cursor'],[runtime.daily,'claim','daily'],[runtime.categoryArt,'candidates','art'],[runtime.channelPlaylists,'targets','playlists'],[runtime.poll.classifier,'claim','external'],[runtime.poll.quota,'drain','quota'],[runtime.operators,'prune','prune'],[runtime.commands.phantomCleanup,'reverseCandidates','phantoms'],[runtime.commands.phantomCleanup,'regexCandidates','regex']]){if(typeof object[key]==='function')instrument(object,key,name);}
  ctrl=new AbortController();running=r.runServe({signal:ctrl.signal,runtime,onFatal:()=>{throw Error('Unexpected daemon fatal');}});
  await wait(()=>f.server?.listening&&f.timers.length>=9,'daemon boot');
  const url='http://127.0.0.1:'+f.server.address().port;
  await t.test('optional Auth composition refuses closed identity barrier, permits recovery and closes its source',async()=>{
   const config={sourceId:'00000000-0000-4000-8000-000000000001',generation:'00000000-0000-4000-8000-000000000002',namespace:'worker-auth-fixture',snapshotId:options.snapshotId,catalogHash:hash};let sourceCalls=0,closed=0;
   const source={claim:async claimId=>{sourceCalls++;return {sourceId:config.sourceId,namespace:config.namespace,claimId,status:'empty',events:[]}},inspect:async()=>{throw Error('unused')},ack:async()=>{throw Error('unused')},close:async()=>{closed++}};
   const make=()=>r.createD1WorkerRuntime(binding,{...options,authSync:{config,source}});const initial=f.calls,refused=make();assert.equal(f.calls,initial);await assert.rejects(refused.initialize(),/closed/);assert.equal(sourceCalls,0);
   const recovery=make();await recovery.initialize(undefined,{identityRecovery:true});assert.equal(sourceCalls,0);await assert.rejects(recovery.initialize(),/closed/);await recovery.close();assert.equal(closed,1);
   const target=r.createAuthIdentitySync(binding,config),manifest={...config,identities:[],events:[]};await target.seed(manifest);await target.finishSeed(manifest);const ready=make();await ready.initialize();await ready.authSync.tick();await ready.authSync.tick();assert.equal(sourceCalls,1);await ready.close();assert.equal(closed,2);
  });
  await t.test('native health is in memory and reviewer tokens remain separate',async()=>{
   const quota=await runtime.poll.quota.snapshot();assert.equal(quota.mode,'normal',JSON.stringify({quota,receipts:f.receipts}));const before=f.calls;for(const path of ['/health','/ready','/monitor']){const v=await(await fetch(url+path)).json();assert.equal(v.database.storage,'d1');assert.equal(v.database.schemaCompatible,true);assert.deepEqual(v.chat.quarantines,{open:null,held:0,countedAt:null},'nothing counted before the first chat selection');
    // Request meter (R6): in-memory transport counters on /monitor only, never a D1 read.
    if(path==='/monitor')assert.deepEqual(Object.keys(v.d1Transport.total),['requests','statements','failures','bytes']);else assert.equal(v.d1Transport,undefined);}assert.equal(f.calls,before);assert.equal(f.pg,0);
   for(const [path,protocol,key,role,write]of [['cursor-review','tsukimi-cursor-review/v1',token(2),'cursor_batch_reviewer',{operation:'mutate',batch_id:UUID(7),owner_id:UUID(6),mutations:[MUTATION]}],['scheduled-review','tsukimi-scheduled-review/v1',token(3),'grok_second_pass',{operation:'mutate',mutations:[MUTATION]}]]){
    const request=(secret,body={operation:'capabilities'})=>fetch(url+'/internal/'+path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+secret},body:JSON.stringify({protocol,...body})});
    assert.equal((await request(token(9))).status,401);const response=await request(key);assert.equal(response.status,200);const v=await response.json();assert.equal(v.result.storage,'d1');assert.equal(v.result.role,role);assert.equal(v.result.ready,false,'reviewer writes stay closed unless REVIEW_NATIVE_WRITES=on');assert.equal(v.result.mode,'report-only');
    const calls=f.calls,denied=await request(key,write);assert.equal(denied.status,403);assert.deepEqual(await denied.json(),{error:'review_report_only'});assert.equal(f.calls,calls,'refused before any D1 statement');
   }
   const calls=f.calls,correction=await fetch(url+'/mcp/corrections',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token(1)},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'review_classification',arguments:CLASSIFICATION}})});
   assert.equal(correction.status,200);assert.deepEqual((await correction.json()).result,{isError:true,content:[{type:'text',text:'writer_unavailable'}]});assert.equal(f.calls,calls,'no correction admission or write');
   for(const path of ['/health','/ready','/monitor'])assert.deepEqual((await(await fetch(url+path)).json()).reviewers,{writes:'off',ready:false});assert.equal(f.calls,calls);
  });
  await t.test('all original startup and daily schedules execute native paths',async()=>{
   const first=f.timers.filter(x=>!x.cancelled);assert.deepEqual(first.map(x=>x.ms).sort((a,b)=>a-b),[10000,10000,10000,10000,10000,10000,10000,40000,55000,900000]);
   for(const timer of first){timer.cancelled=true;timer.fn();await delay(30);}
   await wait(()=>f.methods.poll&&f.methods.chat&&f.methods.push&&f.methods.clips&&f.methods.websub&&f.methods.notifications&&f.methods.art&&f.methods.playlists&&f.methods.prune&&f.methods.phantoms&&f.methods.daily>=8,'every lane');
   await wait(()=>!f.active,'native operations settle');assert.equal(f.pg,0);assert.deepEqual(f.errors,[],"native operations must actually succeed");assert.deepEqual(f.logs.filter(x=>x.k==='error'),[],"no producer failures");const youtube=f.fetches.filter(s=>s.startsWith('https://www.googleapis.com/youtube/v3/')),admin=f.fetches.filter(s=>s.startsWith(AUTH_ADMIN+'/auth/v1/admin/users?'));
   assert.equal(youtube.length+admin.length,f.fetches.length);assert.equal(youtube.length,2,'music job uses native admission and accounting for both synthetic requests');assert.equal(admin.length,1,'one read-only Auth Admin page for the daily reconciliation');
   // The chat lane's continuous selection carried the quarantine count; /monitor reads it from memory.
   const counted=f.calls,{chat}=await(await fetch(url+'/monitor')).json();assert.equal(f.calls,counted,'/monitor makes no D1 request');
   assert.deepEqual({...chat.quarantines,countedAt:typeof chat.quarantines.countedAt},{open:0,held:0,countedAt:'number'});
   assert.ok(f.receipts.some(x=>x.sql.includes('public__stream s')&&x.sql.includes('(SELECT count(*) FROM app_chat_quarantine)')),'counted inside the chat selection statement');
   const jobs=(await db.prepare('SELECT job_name,last_status FROM public__worker_job_run ORDER BY job_name').all()).results;assert.equal(jobs.length,9);for(const name of ['auth-identity-reconcile','prune-viewer-snapshots','cleanup-phantom-collabs','youtube-availability-daily','youtube-archive-availability-daily'])assert.ok(jobs.some(x=>x.job_name===name),name);assert.equal(f.methods.regex,undefined,'the daily cleanup runs only the reverse-mention lane');assert.ok(jobs.every(x=>x.last_status==='ok'),JSON.stringify({jobs,logs:f.logs.filter(x=>x.k==='error')}));
   // CURSOR_REVIEW_BATCH_ENABLED=true, reviewers closed: a v2 run would stop at ready=false and its group end lease_expired.
   assert.equal(f.methods.cursor,undefined,'closed reviewers hold Cursor batch dispatch');
   assert.equal(f.logs.filter(x=>x.k==='warn'&&/Cursor review batches held/.test(x.a[0])).length,1,'held dispatch is reported once at startup');
   // The gate is read per tick: ready reviewers release the same schedule.
   const status=runtime.reviewerStatus;runtime.reviewerStatus=()=>({writes:'report-only',ready:true});
   try{for(const timer of f.timers.filter(x=>!x.cancelled&&x.ms===30000)){timer.cancelled=true;timer.fn();await delay(30);}
    await wait(()=>f.methods.cursor>=1,'released Cursor dispatch');await wait(()=>!f.active,'dispatch settles');}
   finally{runtime.reviewerStatus=status;}
   assert.deepEqual(f.errors,[]);assert.equal(f.pg,0);
  });
  await t.test('explicit REVIEW_NATIVE_WRITES=on composition reaches the native writers and reports ready',async()=>{
   // As the serving process does: prove the fence and claim the writer, or every corrections batch is refused.
   const open=r.createD1WorkerRuntime(binding,{...options,reviewWrites:'on'});await open.initialize(undefined,{correctionsWriter:true});const calls=f.calls;
   assert.deepEqual(await open.scheduledReviewer.call({protocol:'tsukimi-scheduled-review/v1',operation:'create_event',event:{id:UUID(3),slug:'fixture-team',title:'Fixture',detection_method:'collab_overlap'},members:[MEMBER]}),{status:'out_of_scope',changed:0});
   assert.deepEqual(await open.corrections.call('review_classification',CLASSIFICATION),{status:'out_of_scope',changed:0});assert.ok(f.calls>=calls+3,'admission and both writers executed on D1');
   assert.deepEqual(open.reviewerStatus(),{writes:'on',ready:true});assert.deepEqual(runtime.reviewerStatus(),{writes:'off',ready:false});
   for(const [store,protocol]of [[open.batchReviewer,'tsukimi-cursor-review/v1'],[open.scheduledReviewer,'tsukimi-scheduled-review/v1']]){const cap=await store.call({protocol,operation:'capabilities'});assert.equal(cap.ready,true);assert.equal(cap.mode,'write');}
   const cap=await open.corrections.call('review_capabilities',{});assert.equal(cap.ready,true);assert.equal(cap.read_only,'off');
   await open.close();
  });
  await t.test('REVIEW_NATIVE_WRITES=report-only makes batch and scheduled reviewers ready but refuses their writes before D1',async()=>{
   const soak=r.createD1WorkerRuntime(binding,{...options,reviewWrites:'report-only'}),calls=f.calls;
   assert.deepEqual(soak.reviewerStatus(),{writes:'report-only',ready:true});
   for(const [store,protocol,write]of [[soak.batchReviewer,'tsukimi-cursor-review/v1',{operation:'mutate',batch_id:UUID(7),owner_id:UUID(6),mutations:[MUTATION]}],[soak.scheduledReviewer,'tsukimi-scheduled-review/v1',{operation:'create_event',event:{id:UUID(3),slug:'fixture-team',title:'Fixture',detection_method:'collab_overlap'},members:[MEMBER]}]]){
    const cap=await store.call({protocol,operation:'capabilities'});assert.equal(cap.ready,true);assert.equal(cap.mode,'report-only');
    await assert.rejects(store.call({protocol,...write}),/review_report_only/);
   }
   await assert.rejects(soak.corrections.call('review_classification',CLASSIFICATION),/writer_unavailable/);
   assert.equal(f.calls,calls,'report-only writes are refused before any D1 statement');
  });
  await t.test('shutdown joins a pending producer before quota drain and listener completion',async()=>{
   let release;const gate=new Promise(r=>release=r),old=runtime.notifications.select;
   // Block a real native producer wrapper after admission, then observe teardown order.
   const method=typeof old==='function'?'select':'claim',saved=runtime.notifications[method];
   runtime.notifications[method]=async(...args)=>{f.order.push('blocked-notify:start');await gate;f.order.push('blocked-notify:end');return saved.apply(runtime.notifications,args);};
   const next=f.timers.find(x=>!x.cancelled&&x.ms===30000);assert.ok(next);next.cancelled=true;next.fn();
   // A precise lane-specific gate is used below when multiple 30-second timers exist.
   if(!f.order.includes('blocked-notify:start')){for(const x of f.timers.filter(x=>!x.cancelled&&x.ms===30000)){x.cancelled=true;x.fn();}}
   await wait(()=>f.order.includes('blocked-notify:start'),'pending notification');
   let releaseRpc;const rpcGate=new Promise(r=>releaseRpc=r),call=runtime.corrections.call.bind(runtime.corrections);
   runtime.corrections.call=async(...args)=>{const result=await call(...args);f.order.push('rpc:start');await rpcGate;f.order.push('rpc:end');return result;};
   const request=fetch(url+'/mcp/corrections',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token(1)},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'review_capabilities',arguments:{}}})}).catch(()=>null);
   await wait(()=>f.order.includes('rpc:start'),'admitted correction');
   let finished=false;running.then(()=>finished=true,()=>finished=true);ctrl.abort();await delay(30);assert.equal(finished,false);
   const cutoff=f.timers.find(x=>!x.cancelled&&x.ms===5000);assert.ok(cutoff);cutoff.fn();release();await delay(30);
   assert.equal(finished,false,'closing a client socket must not drop admitted correction work');releaseRpc();await request;await wait(()=>finished,'daemon exit');await running;
   assert.ok(f.order.lastIndexOf('quota:end')>f.order.indexOf('rpc:end'));
   assert.equal(f.pg,0);assert.equal(f.server.listening,false);assert.ok(f.order.lastIndexOf('quota:end')>f.order.indexOf('blocked-notify:end'));
  });
  t.diagnostic(JSON.stringify({calls:f.calls,readRows:f.reads,writeRows:f.writes,receiptBytes:f.bytes,providerRequests:f.fetches.length,methods:f.methods,postgresCalls:f.pg,hostedCalls:0,warnings:f.logs.filter(x=>x.k!=='info')}));
 // A daemon that rejects still fails this test, after the cleanup: an undisposed Miniflare keeps workerd and this process alive.
 }finally{ctrl?.abort();try{if(running)await Promise.race([running,delay(500)]);}finally{f.server?.closeAllConnections();f.server?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});delete globalThis.__workerRoot;}}
});
