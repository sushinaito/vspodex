import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url));const {PGlite}=dr('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',H=3600000,D=86400000;
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const stamp=v=>new Date(v).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const names=['channel','stream','stream_classification','stream_classify_block','llm_request_budget','llm_model_exhaustion'];
const classification={streamType:'gameplay',game:{canonicalName:null,confidence:0.5},eventName:null,collaborators:[],overallConfidence:0.9,reasoning:'fixture'};
const success=()=>Response.json({candidates:[{content:{parts:[{text:JSON.stringify(classification)}]},finishReason:'STOP'}]});
const args={title:'配信',description:'fixture',gameNameRaw:null,scheduledStartAt:null,hostChannelId:id(1),hostDisplayName:'Fixture',hostPlatformHandles:[],roster:[],externals:[]};

test('native classifier inputs preserve source selection, admission and persistent guards',async t=>{
 const f={now:Date.parse(NOW),requests:[],fetch:null,pgFallback:0,delay:0,dbOffset:0};globalThis.__classifierInputs=f;
 const dir=mkdtempSync(tmpdir()+'/d1-classifier-inputs-');let mf,pg;
 try{
  const code=await build({stdin:{resolveDir:root,contents:`
   export {createD1ClassifierInputStore} from './apps/worker/src/lib/classify/d1-input-store.ts';
   export {pickCandidates,pickAttemptModel} from './apps/worker/src/lib/classify/candidates.ts';
   export {createClassifierAdmission,resetClassifierAdmission} from './apps/worker/src/lib/classify/request-budget.ts';
   export {ensureGuardTables,hydrateGuards,persistClassifyBlock,installExhaustionPersister,flushGuardWrites} from './apps/worker/src/lib/classify/guards.ts';
   export {classifyStreamWithLLM} from './apps/worker/src/lib/llm-classify-stream.ts';
   export {modelExhaustionRegistry} from './apps/worker/src/lib/model-exhaustion.ts';
   export {googleQuotaDayKey,nextGoogleQuotaResetIso} from './apps/worker/src/lib/google-quota-day.ts';
   import {PgDialect} from 'drizzle-orm/pg-core';export const dialect=new PgDialect();
  `},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],define:{'process.env.RECENT_ENDED_DAYS':'"3"','process.env.BACKLOG_CLASSIFY_DAILY_CAP':'"150"','process.env.CLASSIFY_BLOCK_TTL_DAYS':'"30"'},banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__classifierInputs.now]));}static now(){return globalThis.__classifierInputs.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const fetch=(...args)=>{const f=globalThis.__classifierInputs;f.requests.push(args);return f.fetch(...args);};`},plugins:[{name:'offline-classifier',setup(b){
   b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:log|db)$/},a=>a.importer.includes('/apps/worker/')?{path:a.path.endsWith('/db')?'db':'log',namespace:'fixture'}:undefined);
   b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:a.path==='db'?`export function db(){globalThis.__classifierInputs.pgFallback++;throw Error('PostgreSQL fallback forbidden');}`:`export const log={info(){},warn(){},error(){},debug(){}};export async function sleep(ms,signal){signal?.throwIfAborted();globalThis.__classifierInputs.delay+=ms;}`}));
  }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);let serial=0;let runtime=await import(pathToFileURL(dir+'/runtime.mjs').href+'?run='+serial++);
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'classifier-inputs',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'classifier-inputs-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now)+"'")).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){const defs=table.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'"):''}`);for(const c of table.constraints.filter(c=>c.kind==='p'||c.kind==='u'))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);await pg.exec(`CREATE TABLE ${quote(table.name)} (${defs.join(',')})`);}
  let calls,metrics,bytes,fail,loss,malformed,late,store;
  const pgdb={execute:async q=>{const r=runtime.dialect.sqlToQuery(q);return(await pg.query(r.sql.replaceAll('now()',"TIMESTAMPTZ '"+new Date(f.now).toISOString()+"'"),r.params)).rows;}};
  const binding={prepare:sql=>{let query=sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now+f.dbOffset)+"'").replaceAll(YOUTUBE_CLOCK_MS,String(f.now+f.dbOffset));const wrap=s=>({bind:(...v)=>{assert.ok(v.length<=100);return wrap(s.bind(...v));},all:async()=>{calls++;if(fail)throw Error('fixture database unavailable');const r=await s.all();metrics.push(r.meta);bytes+=Buffer.byteLength(JSON.stringify(r));if(loss)throw Error('lost acknowledgement');if(late)await new Promise(resolve=>setTimeout(resolve,1050));return malformed?{...r,results:[{reserved:'bad'}]}:r;},run:async()=>{calls++;if(fail)throw Error('fixture database unavailable');const r=await s.run();metrics.push(r.meta);bytes+=Buffer.byteLength(JSON.stringify(r));if(loss)throw Error('lost acknowledgement');return r;}});return wrap(d1.prepare(query));}};
  const insert=async(table,values)=>{const keys=Object.keys(values),vs=Object.values(values);await pg.query(`INSERT INTO ${table}(${keys.map(quote)})VALUES(${vs.map((_,i)=>'$'+(i+1))})`,vs);await d1.prepare(`INSERT INTO public__${table}(${keys.map(quote)})VALUES(${vs.map(()=>'?')})`).bind(...vs.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const seed=async(n,extra={})=>insert('stream',{id:id(n),channel_id:id(1),platform:'youtube',platform_video_id:'video'+n,title:'配信 '+n,description:'title/説明 '+n,status:'live',created_at:stamp(f.now-n*1000),...extra});
  const setup=async()=>{runtime=await import(pathToFileURL(dir+'/runtime.mjs').href+'?run='+serial++);f.now=Date.parse(NOW);f.dbOffset=0;f.requests=[];f.delay=0;f.pgFallback=0;f.fetch=async()=>success();calls=0;metrics=[];bytes=0;fail=false;loss=false;malformed=false;late=false;await pg.exec('TRUNCATE '+names.join(','));for(const n of [...names].reverse())await d1.prepare('DELETE FROM public__'+n).run();await insert('channel',{id:id(1),slug:'fixture',display_name:'Fixture',primary_platform:'youtube'});store=runtime.createD1ClassifierInputStore(binding);};
  const budget=async(model,day,count)=>insert('llm_request_budget',{model,usage_date:day,requests_reserved:count,updated_at:stamp(f.now)});
  const nativeAdmit=()=>runtime.createClassifierAdmission(store,'primary','fallback');
  const pgAdmit=()=>runtime.createClassifierAdmission(pgdb,'primary','fallback');
  const llm=opts=>runtime.classifyStreamWithLLM(args,{apiKey:'fixture-key',model:'primary',admitRequest:nativeAdmit(),...opts});
  const compareBudget=async()=>{const a=(await d1.prepare('SELECT model,usage_date,requests_reserved FROM public__llm_request_budget ORDER BY model').all()).results;const e=(await pg.query('SELECT model,usage_date::text,requests_reserved FROM llm_request_budget ORDER BY model')).rows;assert.deepEqual(a,e);};
  await t.test('actual candidate query matches source tiers, dates, hidden/classified exclusions and cooldown before LIMIT',async()=>{
   await setup();await seed(10);await seed(11,{status:'scheduled'});await seed(12,{status:'ended',actual_end_at:stamp(f.now-3*D)});await seed(13,{status:'ended',actual_end_at:stamp(f.now-3*D-1)});await seed(14,{is_hidden:true});await seed(15);await insert('stream_classification',{stream_id:id(15),stream_type:'gameplay',model:'primary',confidence:0.9,raw_json:'{}'});await seed(16);await insert('stream_classify_block',{stream_id:id(16),model:'primary',reason:'PROHIBITED_CONTENT',blocked_at:stamp(f.now-D),expires_at:stamp(f.now+1)});await seed(17);await insert('stream_classify_block',{stream_id:id(17),model:'primary',reason:'PROHIBITED_CONTENT',blocked_at:stamp(f.now-D),expires_at:stamp(f.now)});
   for(const [model,exclude,ids] of [['primary',true,[]],['fallback',true,[]],['primary',false,[id(10),id(11)]]]){const expected=await runtime.pickCandidates(pgdb,20,model,exclude,ids);const actual=await runtime.pickCandidates(store,20,model,exclude,ids);assert.deepEqual(actual,expected);assert.ok(actual.every(r=>r.createdAt instanceof Date));}
   const excluded=[...Array.from({length:2499},(_,i)=>id(10000+i)),id(10)];const a=await runtime.pickCandidates(store,1,'primary',true,excluded);assert.equal(a.length,1);assert.equal(a[0].id,id(17));assert.equal(f.pgFallback,0);
   t.diagnostic(JSON.stringify({case:'candidate-selection-with-2500-exclusions',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),responseBytes:bytes}));
  });
  await t.test('UTC backlog cap is bounded at 150 without excluding live, scheduled or recent work',async()=>{
   await setup();for(let n=10;n<160;n++){await seed(n,{status:'ended',actual_end_at:stamp(f.now-4*D)});await insert('stream_classification',{stream_id:id(n),stream_type:'gameplay',model:'primary',confidence:0.9,raw_json:'{}',classified_at:stamp(f.now)});}await seed(170,{status:'ended',actual_end_at:stamp(f.now-4*D)});await seed(171);await seed(172,{status:'scheduled'});await seed(173,{status:'ended',actual_end_at:stamp(f.now-D)});
   for(const now of [Date.parse(NOW),Date.parse('2026-09-29T00:00:00Z')]){f.now=now;const e=await runtime.pickCandidates(pgdb,20,'primary',true);assert.deepEqual(await runtime.pickCandidates(store,20,'primary',true),e);assert.equal(e.some(r=>r.id===id(170)),now!==Date.parse(NOW));}
  });
  await t.test('invalid bounds reject before native dispatch without truncating fields or exclusions',async()=>{
   await setup();for(const batch of [-1,1001,1.5,NaN])await assert.rejects(runtime.pickCandidates(store,batch,'primary',true));await assert.rejects(runtime.pickCandidates(store,20,'primary',true,Array.from({length:2501},(_,i)=>id(i))));assert.equal(calls,0);assert.deepEqual(await runtime.pickCandidates(store,0,'primary',true),[]);assert.equal(calls,0);
  });
  await t.test('parsed zero recent-days/backlog-cap settings preserve source eligibility',async()=>{
   await setup();await seed(10);await seed(11,{status:'ended',actual_end_at:stamp(f.now-1)});
   const source={execute:async q=>{const r=runtime.dialect.sqlToQuery(q);return(await pg.query(r.sql.replaceAll('now()',"TIMESTAMPTZ '"+new Date(f.now).toISOString()+"'"),r.params.map(v=>v===3||v===150?0:v))).rows;}};
   const expected=await runtime.pickCandidates(source,20,'primary',true);
   const raw=await store.candidates({batch:20,model:'primary',excludeBlocked:true,excludedIds:[],recentDays:0,backlogCap:0});
   assert.deepEqual(raw.map(r=>r.id),expected.map(r=>r.id));assert.deepEqual(raw.map(r=>r.id),[id(10)]);
  });
  await t.test('actual shared admission retains last-slot concurrency and independent model ceilings',async()=>{
   await setup();const day=runtime.googleQuotaDayKey();await budget('primary',day,499);await budget('fallback',day,1499);const a=nativeAdmit(),p=pgAdmit();const actual=await Promise.all([a('primary'),a('primary')]);const expected=await Promise.all([p('primary'),p('primary')]);assert.equal(actual.filter(r=>r.admitted).length,1);assert.equal(expected.filter(r=>r.admitted).length,1);assert.deepEqual(await a('fallback'),await p('fallback'));assert.deepEqual(await a('fallback'),await p('fallback'));assert.deepEqual(await a('unconfigured'),await p('unconfigured'));await compareBudget();const before=calls;await a('primary');assert.equal(calls,before);runtime.resetClassifierAdmission();assert.equal((await nativeAdmit()('primary')).admitted,false);await compareBudget();
  });
  await t.test('Pacific normal and DST resets match source and never clear a future-day reservation',async()=>{
   for(const when of ['2026-03-08T09:59:59Z','2026-03-09T06:59:58Z','2026-11-01T08:59:59Z','2026-11-02T07:59:58Z','2026-09-28T23:59:59Z']){await setup();f.now=Date.parse(when);const day=runtime.googleQuotaDayKey();await budget('primary',day,499);assert.deepEqual(await nativeAdmit()('primary'),await pgAdmit()('primary'));await compareBudget();const reset=runtime.nextGoogleQuotaResetIso();f.now=Date.parse(reset);runtime.resetClassifierAdmission();assert.deepEqual(await nativeAdmit()('primary'),await pgAdmit()('primary'));await compareBudget();}
   await setup();await budget('primary','2026-09-29',500);assert.equal((await nativeAdmit()('primary')).admitted,false);assert.equal((await pgAdmit()('primary')).admitted,false);await compareBudget();
  });
  await t.test('a mismatched Pacific calendar fails closed before any provider call or debit',async()=>{
   await setup();f.dbOffset=D;assert.equal((await llm()).result,null);assert.equal(f.requests.length,0);assert.equal((await d1.prepare('SELECT count(*) n FROM public__llm_request_budget').first()).n,0);
  });
  await t.test('budget correction and outages retain existing five-minute and one-minute cache bounds',async()=>{
   await setup();await budget('primary',runtime.googleQuotaDayKey(),500);const a=nativeAdmit();assert.equal((await a('primary')).admitted,false);await d1.prepare('UPDATE public__llm_request_budget SET requests_reserved=400').run();const before=calls;f.now+=299999;assert.equal((await a('primary')).admitted,false);assert.equal(calls,before);f.now++;assert.equal((await a('primary')).admitted,true);
   await setup();fail=true;const failed=nativeAdmit();assert.equal((await failed('primary')).reason,'budget_unavailable');fail=false;const at=calls;f.now+=59999;assert.equal((await failed('primary')).admitted,false);assert.equal(calls,at);f.now++;assert.equal((await failed('primary')).admitted,true);
  });
  await t.test('unknown, malformed and late committed reservations dispatch no HTTP and are never refunded',async()=>{
   for(const kind of ['lost','malformed','late']){await setup();loss=kind==='lost';malformed=kind==='malformed';late=kind==='late';const r=await llm();assert.equal(r.result,null);assert.ok(r.retryAt);assert.equal(f.requests.length,0);assert.equal(calls,1);assert.equal((await d1.prepare('SELECT requests_reserved FROM public__llm_request_budget').first()).requests_reserved,1);}
  });
  await t.test('actual LLM retries and fallback each observe a committed native reservation',async()=>{
   await setup();f.fetch=async(url)=>{const model=decodeURIComponent(url.match(/models\/([^:]+)/)[1]);const r=await d1.prepare('SELECT requests_reserved FROM public__llm_request_budget WHERE model=?').bind(model).first();assert.ok(r.requests_reserved>0);if(model==='primary')return Response.json({error:{message:'synthetic failure'}},{status:500});return success();};const r=await llm({fallbackModel:'fallback'});assert.ok(r.result);assert.equal(r.usedModel,'fallback');assert.deepEqual((await d1.prepare('SELECT model,requests_reserved FROM public__llm_request_budget ORDER BY model').all()).results,[{model:'fallback',requests_reserved:1},{model:'primary',requests_reserved:1}]);assert.equal(f.requests.length,2);
   await setup();let attempts=0;f.fetch=async()=>{assert.equal((await d1.prepare('SELECT requests_reserved FROM public__llm_request_budget').first()).requests_reserved,++attempts);return attempts===1?Response.json({error:{message:'retry'}},{status:503}):success();};assert.ok((await llm()).result);assert.equal(attempts,2);assert.ok(f.delay>=600&&f.delay<=1000,'first retry preserves the existing800ms±25% jitter');
   await setup();const ac=new AbortController();ac.abort();assert.equal((await llm({signal:ac.signal})).result,null);assert.equal(calls,0);assert.equal(f.requests.length,0);
  });
  await t.test('safety block TTL and source upserts exclude only the matching model then expire',async()=>{
   await setup();await seed(10);f.fetch=async()=>Response.json({promptFeedback:{blockReason:'PROHIBITED_CONTENT'}});const refusal=await llm({fallbackModel:'fallback'});assert.equal(refusal.blocked,true);assert.equal(f.requests.length,1);assert.deepEqual(await runtime.ensureGuardTables(store),{block:true,exhaustion:true});const before=calls;await runtime.ensureGuardTables(store);assert.equal(calls,before);await runtime.persistClassifyBlock(store,id(10),'primary','PROHIBITED_CONTENT');await runtime.persistClassifyBlock(pgdb,id(10),'primary','PROHIBITED_CONTENT');
   const a=await d1.prepare('SELECT model,reason,blocked_at,expires_at FROM public__stream_classify_block').first();const e=(await pg.query(`SELECT model,reason,to_char(blocked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS blocked_at,to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at FROM stream_classify_block`)).rows[0];assert.deepEqual(a,e);assert.equal((await runtime.pickCandidates(store,5,'primary',true)).length,0);assert.equal((await runtime.pickCandidates(store,5,'fallback',true)).length,1);
   f.now+=30*D;assert.equal((await runtime.pickCandidates(store,5,'primary',true)).length,1);await runtime.hydrateGuards(store,{block:true,exhaustion:true});assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_classify_block').first()).n,0);
  });
  await t.test('fractional safety TTL preserves the source microsecond expiry',async()=>{
   await setup();await seed(10);for(const ttl of [0.25,0.00000001]){
    const source={execute:async q=>{const r=runtime.dialect.sqlToQuery(q);if(r.sql.includes('INSERT INTO stream_classify_block'))r.params[r.params.length-1]=ttl;return(await pg.query(r.sql.replaceAll('now()',"TIMESTAMPTZ '"+new Date(f.now).toISOString()+"'"),r.params)).rows;}};
    await runtime.persistClassifyBlock(source,id(10),'primary','PROHIBITED_CONTENT');await store.writeBlock(id(10),'primary','PROHIBITED_CONTENT',ttl);
    const expected=(await pg.query(`SELECT to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at FROM stream_classify_block`)).rows[0];assert.deepEqual(await d1.prepare('SELECT expires_at FROM public__stream_classify_block').first(),expected);
   }
  });
  await t.test('structured daily exhaustion is persisted, restored after restart and never shortened',async()=>{
   await setup();runtime.installExhaustionPersister(store);f.fetch=async()=>Response.json({error:{code:429,status:'RESOURCE_EXHAUSTED',details:[{'@type':'type.googleapis.com/google.rpc.QuotaFailure',violations:[{quotaId:'GenerateRequestsPerDayPerProjectPerModel-FreeTier'}]}]}},{status:429});await llm();await runtime.flushGuardWrites();assert.equal(f.requests.length,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__llm_model_exhaustion').first()).n,1);
   runtime=await import(pathToFileURL(dir+'/runtime.mjs').href+'?run='+serial++);store=runtime.createD1ClassifierInputStore(binding);await runtime.hydrateGuards(store,await runtime.ensureGuardTables(store));const r=await llm();assert.equal(r.allExhausted,true);assert.equal(f.requests.length,1);const day=runtime.googleQuotaDayKey(),reset=runtime.nextGoogleQuotaResetIso();await store.writeExhaustion({model:'primary',day,resetAt:new Date(Date.parse(reset)-H).toISOString()});assert.equal((await d1.prepare('SELECT reset_at FROM public__llm_model_exhaustion').first()).reset_at,stamp(reset));await store.writeExhaustion({model:'primary',day,resetAt:new Date(Date.parse(reset)+H).toISOString()});assert.equal((await d1.prepare('SELECT reset_at FROM public__llm_model_exhaustion').first()).reset_at,stamp(Date.parse(reset)+H));
  });
  await t.test('guard caches belong to each store; best-effort failures do not cause repeated probes',async()=>{
   await setup();fail=true;assert.deepEqual(await runtime.ensureGuardTables(store),{block:false,exhaustion:false});fail=false;const another=runtime.createD1ClassifierInputStore(binding);assert.deepEqual(await runtime.ensureGuardTables(another),{block:true,exhaustion:true});const before=calls;await runtime.ensureGuardTables(store);assert.equal(calls,before);
   await insert('llm_model_exhaustion',{model:'primary',day:runtime.googleQuotaDayKey(),reset_at:stamp(runtime.nextGoogleQuotaResetIso()),marked_at:stamp(f.now)});await runtime.hydrateGuards(store,{block:false,exhaustion:false});await runtime.hydrateGuards(another,{block:true,exhaustion:true});assert.equal(runtime.modelExhaustionRegistry.isExhausted('primary'),true);const after=calls;await runtime.hydrateGuards(another,{block:true,exhaustion:true});assert.equal(calls,after);assert.equal(f.pgFallback,0);
  });
 }finally{await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});delete globalThis.__classifierInputs;}
});
