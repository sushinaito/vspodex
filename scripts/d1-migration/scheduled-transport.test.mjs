import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {d1RuntimeManifest,installD1Runtime} from '../automation-review-d1-runtime.mjs';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {cursorClientFixture,CLIENT_TOKEN as token} from '../test-helpers/cursor-client-fixture.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));

const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const tools=createRequire(createRequire(new URL('../../apps/web/package.json',import.meta.url)).resolve('wrangler/package.json'));
const protocol='tsukimi-scheduled-review/v1',path='/internal/scheduled-review';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const NOW=Date.now(),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const body=(operation,args={})=>Buffer.from(JSON.stringify({protocol,operation,...args}));
const query=(table,columns,column,value)=>({table,columns,where:[{column,op:'eq',value}]});

test('actual authenticated scheduled CLI/native D1 workflow preserves source scope and authority',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-scheduled-transport-');let mf,f,handler;let httpCalls=0,calls=0,reads=0,writes=0,receiptBytes=0,after=null,before=null;
 try{
  const pin=createHash('sha256').update(d1RuntimeManifest()).digest('hex');
  const installed=installD1Runtime(root+'docs/automations/grok-second-pass/releases/'+pin,dir+'/runtime',pin);
  const client=installed.directory+'/client/automation-scheduled-client.mjs';
  const compiled=await tools('esbuild').build({stdin:{resolveDir:root,contents:"export {createScheduledReviewerHandler} from './apps/worker/src/review/scheduled-http.ts';export {createNativeScheduledReviewer} from './apps/worker/src/review/scheduled-native.ts';"},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules']});writeFileSync(dir+'/runtime.mjs',compiled.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'scheduled-http',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'scheduled-http-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll("'now'","'"+stamp(NOW)+"'")).run();
  const originals=new WeakMap();const wrap=s=>{const out={bind:(...p)=>wrap(s.bind(...p))};originals.set(out,s);return out;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'"))),batch:async statements=>{calls++;await before?.();const result=await d1.batch(statements.map(s=>originals.get(s)));receiptBytes+=Buffer.byteLength(JSON.stringify(result));for(const row of result){reads+=row.meta.rows_read;writes+=row.meta.rows_written;}await after?.();return result;}};
  const claimed=new Set(),claim=run=>{if(claimed.has(run))throw Object.assign(Error('already reserved'),{code:'EEXIST'});claimed.add(run);};
  const store=options=>r.createNativeScheduledReviewer(binding,{mode:'write',evidenceClaim:claim,...options});
  const set=async(options={})=>{await handler?.close();handler=r.createScheduledReviewerHandler({token,store:store(),...options});};
  await set();f=await cursorClientFixture((req,res)=>{httpCalls++;return handler.handle(req,res);});const url=f.url.replace('/internal/cursor-review',path);
  const run=(operation,args={},options={})=>f.run(body(operation,args),{nodeArgs:[client],...options,env:{SCHEDULED_REVIEW_URL:url,SCHEDULED_REVIEW_TOKEN:token,...options.env}});
  const call=async(operation,args={})=>{const out=await run(operation,args);assert.equal(out.code,0,out.stderr);assert.equal(out.stderr,'');const parsed=JSON.parse(out.stdout);assert.equal(parsed.protocol,protocol);return parsed.result;};
  const raw=(value,options={})=>new Promise((resolve,reject)=>{const bytes=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));const req=https.request(new URL(options.path??path,url),{method:options.method??'POST',ca:readFileSync(f.directory+'/cert.pem'),headers:{authorization:'Bearer '+token,'content-type':'application/json','content-length':String(bytes.length),...options.headers}},res=>{const chunks=[];res.on('data',p=>chunks.push(p));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}));});req.on('error',reject);req.end(bytes);});
  const fail=out=>{assert.notEqual(out.code,0);assert.equal(out.stdout,'');assert.ok(!out.stderr.includes(token));assert.ok(!out.stderr.includes('private-secret'));return JSON.parse(out.stderr);};
  const mutate=value=>({table:'stream_classification',operation:'update',key:{stream_id:id(1)},values:{stream_type:value},expected:{stream_type:'game'}});
  await t.test('construction/capabilities remain inert and advertise only the fixed scheduled operations',async()=>{
   assert.equal(calls,0);assert.throws(()=>store({mode:'admin'}));const caps=await call('capabilities');assert.equal(caps.role,'grok_second_pass');assert.equal(caps.ready,true);assert.equal(caps.mode,'write');assert.equal(caps.max_scope_streams,4096);assert.equal(caps.max_event_members,64);assert.deepEqual(caps.operations,['capabilities','scope','read','lookup_identities','find_collaborators','party_recheck','mutate','create_event','upsert_twitch']);assert.equal(calls,0);
   await set({token:'weak'});assert.equal((await raw({protocol,operation:'capabilities'})).status,503);await set();
  });
  await t.test('real TLS CLI executes scope, lossless evidence, conditional repairs, event and Twitch readback with no batch lease',async()=>{
   await d1.prepare("INSERT INTO public__channel(id,slug,display_name,primary_platform,review_status,is_active)VALUES(?,'transport-host','Host','youtube','approved',1)").bind(id(900)).run();
   for(const [n,status,start]of [[1,'live',stamp(NOW-3600000)],[2,'scheduled','2099-12-31T00:00:00.000001Z'],[3,'ended',stamp(NOW)]])await d1.prepare('INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,scheduled_start_at,actual_start_at)VALUES(?,?,\'youtube\',?,?,?,?,?)').bind(id(n),id(900),'transport-'+n,'Synthetic title',status,start,status==='live'?start:null).run();
   await d1.prepare("INSERT INTO public__stream_classification(stream_id,stream_type,confidence,model,raw_json)VALUES(?,'other',0.5,'fixture',?)").bind(id(1),'{"n":9007199254740993}').run();await d1.prepare("INSERT INTO public__external_streamer(id,raw_name,review_status,platform,platform_channel_id,platform_handle)VALUES(?,'Guest','pending','twitch','555','syntheticguest')").bind(id(910)).run();
   const firstCalls=httpCalls;calls=reads=writes=receiptBytes=0;
   assert.deepEqual((await call('scope')).stream_ids,[id(1),id(2)]);const evidence=await call('read',{query:query('stream_classification',['stream_id','raw_json'],'stream_id',id(1))});assert.equal(evidence.rows[0].raw_json,'{"n":9007199254740993}');
   const lookup=await call('lookup_identities',{query:{table:'external_streamer',columns:['id','review_status','platform_channel_id'],fields:['raw_name'],terms:['guest'],match:'exact'}});assert.equal(lookup.rows[0].id,id(910));assert.equal(lookup.rows[0].review_status,'pending');
   assert.equal((await call('mutate',{mutations:[{table:'stream_classification',operation:'update',key:{stream_id:id(1)},expected:{stream_type:'other'},values:{stream_type:'game',game_canonical:'テスト'}},{table:'external_streamer',operation:'update',key:{id:id(910)},expected:{review_status:'pending'},values:{review_status:'approved'}},{table:'stream_collaborator',operation:'insert',values:{stream_id:id(1),raw_name:'Guest',external_streamer_id:id(910),confidence:1,review_status:'approved',source:'untrusted'}}]})).changed,3);
   assert.equal((await call('read',{query:query('stream_collaborator',['source'],'stream_id',id(1))})).rows[0].source,'manual:grok-review');
   const event={id:id(850),slug:'transport-team',title:'Team',detection_method:'collab_overlap'};const members=[1,2].map(n=>({stream_id:id(n),expected_event_id:null,expected_added_reason:null,expected_added_at:null}));assert.deepEqual(await call('create_event',{event,members}),{status:'applied',changed:2,event_id:id(850)});
   const twitch=await call('upsert_twitch',{evidence:{host_id:id(1),external_id:id(910),broadcaster_id:'555',handle:'syntheticguest',broadcast_id:'888888',started_at:stamp(NOW-3600000),observed_at:stamp(NOW),expected_updated_at:null,title:'Broadcast',thumbnail_url:'https://example.test/image.jpg'}});assert.equal(twitch.status,'applied');assert.equal((await call('read',{query:query('external_stream',['platform_video_id','status'],'id',twitch.row.id)})).rows[0].status,'live');
   assert.equal((await d1.prepare('SELECT count(*) n FROM cursor_review__batches').first()).n,0);assert.equal(httpCalls-firstCalls,8);assert.equal(calls,8);t.diagnostic(JSON.stringify({case:'actual scheduled CLI/TLS/native repair',calls,reads,writes,receiptBytes}));
  });
  await t.test('transport and role/schema failures reject before any native query',async()=>{
   const count=calls;for(const [options,status]of [[{headers:{authorization:'Bearer '+('x'.repeat(64))}},401],[{headers:{origin:'https://example.test'}},403],[{method:'GET'},405],[{headers:{'content-type':'text/plain'}},415],[{path:'/internal/cursor-review'},404]])assert.equal((await raw({protocol,operation:'scope'},options)).status,status);
   for(const value of [Buffer.from([0xff]),{protocol,operation:'claim',batch_id:id(700),owner_id:id(600)},{protocol,operation:'scope',role:'postgres'},{protocol:'tsukimi-cursor-review/v1',operation:'scope'},{protocol,operation:'read',query:{} ,batch_id:id(1)},{protocol,operation:'find_collaborators',stream_id:id(1),run_id:id(600),owner_id:id(600)}])assert.equal((await raw(value)).status,400);
   assert.equal((await raw(Buffer.alloc(1049601,32))).status,413);assert.equal(calls,count);
   const denied=await raw({protocol,operation:'read',query:query('user_profile',['id'],'id',id(1))});assert.equal(denied.status,500);assert.equal(calls,count);assert.equal(denied.body.error,'review_outcome_unknown; verify state before any future attempt');
  });
  await t.test('report-only reads work while every product writer is denied before native I/O',async()=>{
   await set({store:store({mode:'report-only'})});assert.equal((await call('capabilities')).mode,'report-only');assert.equal((await call('scope')).stream_ids.length,2);const count=calls;
   for(const [op,args]of [['mutate',{mutations:[mutate('talk')]}],['create_event',{event:{},members:[{}]}],['upsert_twitch',{evidence:{}}]]){const error=fail(await run(op,args));assert.equal(error.outcome,'rejected');assert.equal(error.error,'review_report_only');}assert.equal(calls,count);await set();
  });
  await t.test('cached discovery keeps one local attempt per scheduled run and shared durable admission',async()=>{
   const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(NOW);
   await d1.prepare('INSERT INTO public__reverse_collaborator_budget(id,usage_date,lookups,searches,ordinary)VALUES(1,?,0,0,0) ON CONFLICT(id)DO UPDATE SET usage_date=excluded.usage_date,lookups=0,searches=0,ordinary=0').bind(day).run();
   const args={stream_id:id(1),run_id:id(660),suspects:[]};const first=await call('find_collaborators',args);assert.equal(first.status,'evidence');assert.deepEqual(await d1.prepare('SELECT lookups,searches,ordinary FROM public__reverse_collaborator_budget WHERE id=1').first(),{lookups:1,searches:0,ordinary:0});const count=calls;const second=await call('find_collaborators',args);assert.equal(second.status,'run_budget_exhausted');assert.equal(calls,count);assert.equal(claimed.size,1);
   await d1.prepare('UPDATE public__reverse_collaborator_budget SET lookups=20 WHERE id=1').run();assert.equal((await call('find_collaborators',{...args,run_id:id(661)})).status,'lookup_budget_denied');assert.equal(calls,count+1);for(const table of ['youtube_admission_day','youtube_quota_usage'])assert.equal((await d1.prepare('SELECT count(*) n FROM public__'+table).first()).n,0);
  });
  await t.test('stale conditional transactions roll back; lost committed receipts remain unknown without replay',async()=>{
   const beforeType=(await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).first()).stream_type;
   fail(await run('mutate',{mutations:[mutate('talk'),{...mutate('music'),expected:{stream_type:'missing'}}]}));assert.equal((await d1.prepare('SELECT stream_type FROM public__stream_classification WHERE stream_id=?').bind(id(1)).first()).stream_type,beforeType);
   const count=calls,requests=httpCalls;after=()=>{throw Error('private-secret lost committed receipt');};const error=fail(await run('mutate',{mutations:[mutate('talk')]}));after=null;assert.equal(error.outcome,'unknown');assert.equal(calls,count+1);assert.equal(httpCalls,requests+1);assert.equal((await call('read',{query:query('stream_classification',['stream_type'],'stream_id',id(1))})).rows[0].stream_type,'talk');
  });
  await t.test('two in-flight requests are admitted; overlap/close cannot execute or lose shutdown ownership',async()=>{
   let entered=0,release,bothResolve,closed=0;const blocked=new Promise(resolve=>{release=resolve;}),both=new Promise(resolve=>{bothResolve=resolve;});before=async()=>{if(++entered===2)bothResolve();await blocked;};const native=store();await set({store:{call:x=>native.call(x),close:async()=>{closed++;await native.close();}}});
   const a=raw({protocol,operation:'scope'}),b=raw({protocol,operation:'scope'});await both;assert.equal((await raw({protocol,operation:'scope'})).status,429);const closing=handler.close();assert.equal(closed,0);assert.equal((await raw({protocol,operation:'scope'})).status,503);release();assert.equal((await a).status,200);assert.equal((await b).status,200);await closing;await handler.close();assert.equal(closed,1);before=null;await set();
  });
  await t.test('server rejects oversized output without claiming successful work',async()=>{
   await set({store:{call:async()=>({padding:'x'.repeat(262144)}),close:async()=>{}}});assert.equal((await raw({protocol,operation:'capabilities'})).status,500);await set();
  });
  await t.test('the actual client receives all4096scope IDs once, above the separate batch64KiB ceiling',async()=>{
   await d1.prepare('DELETE FROM public__stream').run();await d1.prepare("WITH RECURSIVE n(x)AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4096)INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) SELECT printf('00000000-0000-4000-8000-%012d',x),?,'youtube','limit-'||x,'Scheduled','scheduled' FROM n").bind(id(900)).run();const count=calls,requests=httpCalls;const result=await run('scope');assert.equal(result.code,0,result.stderr);assert.ok(Buffer.byteLength(result.stdout)>65536);assert.equal(JSON.parse(result.stdout).result.stream_ids.length,4096);assert.equal(calls,count+1);assert.equal(httpCalls,requests+1);
  });
 }finally{await f?.close();await handler?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
