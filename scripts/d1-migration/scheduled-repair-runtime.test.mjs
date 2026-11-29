import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const tools=createRequire(wr.resolve('wrangler/package.json'));
const {build}=tools('esbuild');
const dr=createRequire(new URL('../../packages/db/package.json',import.meta.url));
const {PGlite}=dr('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',NOW6='2026-09-28T14:30:00.000000Z';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const ago=ms=>new Date(Date.parse(NOW)-ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const H=3600000,D=24*H;
const names=['channel','channel_platform_link','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control'];
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const sample=(n,extra={})=>({platformVideoId:'video'+String(n).padStart(6,'0'),title:'配信 '+n,description:null,status:'scheduled',scheduledStartAt:new Date(ago(4*H)),actualStartAt:null,actualEndAt:null,concurrentViewers:null,thumbnailUrl:null,isMembersOnly:false,hasArchive:false,gameNameRaw:null,...extra});

// Failure modes and caps are recorded in the phase gate before these tests.
// PostgreSQL executes the definition pinned by the saved source catalog; the
// actual worker caller and native store execute against local workerd D1.
test('scheduled-stream repair matches PostgreSQL and the actual worker caller',async t=>{
 const f={pgCalls:0,requests:[],fetch:null};globalThis.__scheduledRepair=f;
 const dir=mkdtempSync(tmpdir()+'/d1-scheduled-repair-');let mf,pg;
 try{
  const code=await build({stdin:{resolveDir:root,contents:`
   export {reconcileStaleScheduled,staleScheduledSelector} from './apps/worker/src/lib/reconcile-stale-scheduled.ts';
   export {createD1ScheduledRepairStore} from './apps/worker/src/lib/d1-scheduled-repair-store.ts';
   export {reconcileScheduledStreams,selectStaleScheduled} from './packages/db/src/d1/scheduled-repair.ts';
   import {PgDialect} from 'drizzle-orm/pg-core';export const dialect=new PgDialect();
  `},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:['${NOW}']));}static now(){return NativeDate.parse('${NOW}');}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};`},plugins:[{name:'offline-repair',setup(b){
   b.onResolve({filter:/^\.\/db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);
   b.onResolve({filter:/^\.\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'fixture'}:undefined);
   b.onResolve({filter:/^\.\/quota$/},a=>a.importer.endsWith('/reconcile-stale-scheduled.ts')?{path:'quota',namespace:'fixture'}:undefined);
   b.onResolve({filter:/^@tsukimi\/platform$/},()=>({path:'platform',namespace:'fixture'}));
   b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:a.path==='db'?`export function db(){globalThis.__scheduledRepair.pgCalls++;throw Error('PostgreSQL fallback forbidden');}`:a.path==='log'?`export const log={info(){},debug(){},error(){},warn(){}};`:a.path==='quota'?`export async function getQuotaSnapshot(){throw Error('PostgreSQL quota fallback forbidden');}`:`export * from './packages/platform/src/index.ts';export const youtubeAdapter={async fetchStreamsByVideoIds(ids,options){const f=globalThis.__scheduledRepair;f.requests.push({ids,options});return f.fetch(ids,options);}};`}));
  }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const runtime=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'scheduled-repair',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'scheduled-repair-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
  for(const table of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){
   const defs=table.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'").replaceAll('clock_timestamp()',"TIMESTAMPTZ '"+NOW+"'"):''}`);
   for(const c of table.constraints.filter(c=>c.kind==='p'||c.kind==='u'))defs.push(`${c.kind==='p'?'PRIMARY KEY':'UNIQUE'} (${c.columns.map(quote).join(',')})`);
   await pg.exec(`CREATE TABLE ${quote(table.name)} (${defs.join(',')})`);
  }
  const migration=readFileSync(root+'packages/db/migrations/0098_snapshot_writer_locking.sql','utf8');
  for(const name of ['lock_channel_snapshot','reconcile_scheduled_streams']){
   const source=migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?END \\$\\$;'))[0];await pg.exec(source);
   const signature=name==='lock_channel_snapshot'?'uuid,text':'uuid[],uuid[]';
   assert.equal((await pg.query(`SELECT md5(pg_get_functiondef('public.${name}(${signature})'::regprocedure)) hash`)).rows[0].hash,catalog.functions.find(f=>f.name===name).definitionMd5);
   await pg.exec(source.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'"));
  }
  let calls,metrics,bytes,loss,malformed,truncated,quotaMode,quotaCalls;
  const originals=new WeakMap();const collect=r=>{metrics.push(r.meta);bytes+=Buffer.byteLength(JSON.stringify(r));return r;};
  const wrap=(s,sql)=>{const w={bind:(...v)=>wrap(s.bind(...v),sql),all:async()=>{calls++;return collect(await s.all());}};originals.set(w,s);return w;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+NOW6+"'")),sql),batch:async ss=>{calls++;const r=await d1.batch(ss.map(s=>originals.get(s)));r.forEach(collect);if(loss)throw Error('lost acknowledgement');if(malformed)return r.slice(1);if(truncated)r[1].results=r[1].results.slice(1);return r;}};
  const insert=async(table,values)=>{const keys=Object.keys(values),vs=Object.values(values);await pg.query(`INSERT INTO ${quote(table)}(${keys.map(quote)})VALUES(${vs.map((_,i)=>'$'+(i+1))})`,vs);await d1.prepare(`INSERT INTO public__${table}(${keys.map(quote)})VALUES(${vs.map(()=>'?')})`).bind(...vs.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const update=async(table,values,identity)=>{const entries=Object.entries(values),vs=entries.map(e=>e[1]);await pg.query(`UPDATE ${table} SET ${entries.map(([k],i)=>quote(k)+'=$'+(i+1))} WHERE id=$${vs.length+1}`,[...vs,identity]);await d1.prepare(`UPDATE public__${table} SET ${entries.map(([k])=>quote(k)+'=?')} WHERE id=?`).bind(...vs.map(v=>typeof v==='boolean'?Number(v):v),typeof identity==='boolean'?Number(identity):identity).run();};
  const seed=async(n,extra={})=>insert('stream',{id:id(n),channel_id:id(1),platform:'youtube',platform_video_id:sample(n).platformVideoId,title:'配信 '+n,status:'scheduled',scheduled_start_at:ago(4*H),updated_at:ago(7*H),...extra});
  let store;
  const setup=async(mode='legacy')=>{
   await pg.exec('TRUNCATE '+names.join(','));for(const n of [...names].reverse().filter(n=>!['channel','channel_platform_link'].includes(n)))await d1.prepare('DELETE FROM public__'+n).run();await d1.prepare('DELETE FROM public__channel_platform_link').run();await d1.prepare('DELETE FROM public__channel').run();await d1.prepare('DELETE FROM app_ingest_operation').run();
   await insert('channel',{id:id(1),slug:'fixture',display_name:'Fixture',primary_platform:'youtube',is_active:true,review_status:'approved'});
   await insert('channel_platform_link',{id:id(2),channel_id:id(1),platform:'youtube',platform_channel_id:'UC'+'a'.repeat(22)});
   if(mode)await insert('youtube_status_control',{id:true,mode,strict_since:mode==='legacy'?null:'2026-09-28'});
   calls=0;metrics=[];bytes=0;loss=false;malformed=false;truncated=false;quotaMode='normal';quotaCalls=0;f.pgCalls=0;f.requests=[];f.fetch=async()=>[];
   store=runtime.createD1ScheduledRepairStore(binding,async()=>{quotaCalls++;return {mode:quotaMode,limit:60000,unitsUsed:0,backgroundUnitsUsed:0,usageDate:'2026-09-28'};});
  };
  const compare=async()=>{
   const expected=(await pg.query(`SELECT id,status,is_hidden,hidden_reason,to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at FROM stream ORDER BY id`)).rows.map(r=>({...r,is_hidden:Number(r.is_hidden)}));
   const actual=(await d1.prepare('SELECT id,status,is_hidden,hidden_reason,updated_at FROM public__stream ORDER BY id').all()).results;assert.deepEqual(actual,expected);return actual;
  };
  const primitive=async(attempted,gone)=>{const e=(await pg.query('SELECT * FROM reconcile_scheduled_streams($1::uuid[],$2::uuid[])',[attempted,gone])).rows[0];const a=await runtime.reconcileScheduledStreams(binding,attempted,gone);assert.deepEqual(a,{twitchSegmentsHidden:e.twitch_segments_hidden,youtubeNoshowsHidden:e.youtube_noshows_hidden,upstreamGoneHidden:e.upstream_gone_hidden});await compare();return a;};
  const run=(options={})=>runtime.reconcileStaleScheduled({store,...options});

  await t.test('source definition drift is rejected',()=>{const changed=structuredClone(catalog);changed.functions.find(f=>f.name==='reconcile_scheduled_streams').definitionMd5='changed';assert.throws(()=>buildSchema(changed,{allowIncompleteForLocalTests:true}),/source definition drift/);});
  await t.test('retirement matches strict boundaries, provenance and Twitch placeholder policy',async()=>{
   await setup();await seed(10,{scheduled_start_at:ago(7*D+1)});await seed(11,{scheduled_start_at:ago(7*D)});await seed(12,{scheduled_start_at:ago(8*D),hidden_reason:'manual_unhide'});await seed(13,{scheduled_start_at:ago(8*D),is_hidden:true});await seed(14,{platform:'twitch',platform_video_id:'schedule:future',scheduled_start_at:ago(-D)});await seed(15,{platform:'twitch',platform_video_id:'real-video',scheduled_start_at:null});await seed(16,{platform:'twitch',platform_video_id:'schedule:none',scheduled_start_at:null});await seed(17,{status:'live',scheduled_start_at:ago(8*D)});await seed(18,{platform:'twitch',platform_video_id:'Schedule:wrong-case'});await seed(19,{platform:'twitch',platform_video_id:'SCHEDULE:wrong-case'});
   assert.deepEqual(await primitive(null,null),{twitchSegmentsHidden:2,youtubeNoshowsHidden:1,upstreamGoneHidden:0});assert.equal(calls,1);assert.deepEqual(await primitive(null,null),{twitchSegmentsHidden:0,youtubeNoshowsHidden:0,upstreamGoneHidden:0});
  });
  await t.test('retirement caps at 200 using source order, including NULL schedule and UUID ties',async()=>{
   await setup();for(let n=10;n<215;n++)await seed(n,{scheduled_start_at:n===214?null:ago(8*D+(n%3)*H),platform:n===214?'twitch':'youtube',platform_video_id:n===214?'schedule:null':sample(n).platformVideoId});
   const r=await primitive(null,null);assert.equal(r.twitchSegmentsHidden+r.youtubeNoshowsHidden,200);assert.equal((await d1.prepare('SELECT is_hidden FROM public__stream WHERE id=?').bind(id(214)).first()).is_hidden,1);assert.equal(calls,1);
   t.diagnostic(JSON.stringify({case:'200-row-native-retirement',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),responseBytes:bytes}));
  });
  await t.test('selector matches exact source thresholds, visibility, channel eligibility and 50-row cap',async()=>{
   await setup();for(const [n,extra] of [[10,{}],[11,{scheduled_start_at:ago(3*H)}],[12,{updated_at:ago(6*H)}],[13,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(8*D),updated_at:ago(D+1)}],[14,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(8*D),updated_at:ago(D)}],[15,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(30*D),updated_at:ago(2*D)}],[16,{is_hidden:true}],[17,{is_hidden:true,hidden_reason:'upstream_gone'}],[18,{hidden_reason:'manual_unhide',scheduled_start_at:ago(4*H+1)}],[19,{status:'live'}],[20,{scheduled_start_at:null}],[21,{platform:'twitch'}]])await seed(n,extra);
   const rendered=runtime.dialect.sqlToQuery(runtime.staleScheduledSelector());const expected=(await pg.query(rendered.sql.replaceAll('now()',"TIMESTAMPTZ '"+NOW+"'"),rendered.params)).rows;assert.deepEqual(await runtime.selectStaleScheduled(binding,50),expected);
   for(const values of [{is_active:false},{is_active:true,review_status:'pending'}]){await update('channel',values,id(1));assert.deepEqual(await runtime.selectStaleScheduled(binding,50),[]);}await update('channel',{review_status:'approved'},id(1));for(let n=30;n<90;n++)await seed(n,{scheduled_start_at:ago(4*H+n)});assert.equal((await runtime.selectStaleScheduled(binding,50)).length,50);
   const before=calls;assert.deepEqual(await runtime.selectStaleScheduled(binding,0),[]);for(const cap of [-1,51,NaN,Infinity,1.5])await assert.rejects(runtime.selectStaleScheduled(binding,cap));assert.equal(calls,before);
  });
  await t.test('completion rechecks source eligibility after provider delay and backs off all attempted scheduled rows',async()=>{
   await setup();await seed(10);await seed(11,{scheduled_start_at:ago(-H)});await seed(12,{updated_at:ago(H)});await seed(13,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(8*D),updated_at:ago(2*D)});await seed(14,{is_hidden:true});await seed(15,{hidden_reason:'manual_unhide'});await seed(16,{status:'live'});await seed(17,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(31*D),updated_at:ago(2*D)});
   const ids=Array.from({length:8},(_,i)=>id(10+i));assert.equal((await primitive(ids,ids)).upstreamGoneHidden,2);assert.equal((await primitive(ids,ids)).upstreamGoneHidden,0);
   await setup();await seed(10);await update('channel',{review_status:'pending'},id(1));assert.equal((await primitive([id(10)],[id(10)])).upstreamGoneHidden,0);
  });
  await t.test('every non-legacy mode forbids gone hides; control absence forbids any cleanup or backoff',async()=>{
   const modes=catalog.tables.find(t=>t.name==='youtube_status_control').columns.find(c=>c.name==='mode');
   // Mode is a checked text column: use the values supported by the actual controller.
   assert.ok(modes);for(const mode of ['fast','maintenance','fallback']){
    await setup(mode);await seed(10);assert.equal((await primitive([id(10)],[id(10)])).upstreamGoneHidden,0);
   }
   await setup(null);await seed(10,{scheduled_start_at:ago(8*D)});for(const args of [[null,null],[[id(10)],[id(10)]]]){await assert.rejects(runtime.reconcileScheduledStreams(binding,...args));await assert.rejects(pg.query('SELECT * FROM reconcile_scheduled_streams($1::uuid[],$2::uuid[])',args));await compare();}
  });
  await t.test('invalid or oversized completion input fails before dispatch',async()=>{
   await setup();for(const args of [[null,[]],[[],[id(1)]],[[id(1)],[id(2)]],[Array(51).fill(id(1)),[]],[[null],[]],[['bad'],[]]])await assert.rejects(runtime.reconcileScheduledStreams(binding,...args));assert.equal(calls,0);await primitive([],[]);await primitive([id(999)],null);
  });
  await t.test('completion is atomic; concurrent duplicates cannot double-hide',async()=>{
   await setup();await seed(10);await d1.prepare("CREATE TRIGGER fail_repair BEFORE UPDATE ON public__stream WHEN OLD.hidden_reason='upstream_gone' BEGIN SELECT RAISE(ABORT,'fixture completion failure');END").run();try{await assert.rejects(runtime.reconcileScheduledStreams(binding,[id(10)],[id(10)]),/fixture completion failure/);await compare();}finally{await d1.prepare('DROP TRIGGER fail_repair').run();}
   const results=await Promise.all([1,2].map(()=>runtime.reconcileScheduledStreams(binding,[id(10)],[id(10)])));assert.equal(results.reduce((n,r)=>n+r.upstreamGoneHidden,0),1);
  });
  await t.test('lost and malformed acknowledgements never retry or claim completion',async()=>{
   for(const kind of ['lost','malformed']){await setup();await seed(10);loss=kind==='lost';malformed=kind==='malformed';await assert.rejects(runtime.reconcileScheduledStreams(binding,[id(10)],[id(10)]));assert.equal(calls,1);assert.equal((await d1.prepare('SELECT hidden_reason FROM public__stream').first()).hidden_reason,'upstream_gone');}
  });
  await t.test('truncated returned rows cannot authorize a successful mutation receipt',async()=>{
   await setup();await seed(10,{scheduled_start_at:ago(8*D)});await seed(11,{scheduled_start_at:ago(8*D)});
   truncated=true;await assert.rejects(runtime.reconcileScheduledStreams(binding,null,null),/acknowledgement/);
   assert.equal(calls,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream WHERE is_hidden=1').first()).n,2);
  });
  await t.test('actual caller retires before quota throttle with no provider or PostgreSQL access',async()=>{
   await setup();await seed(10,{scheduled_start_at:ago(8*D)});quotaMode='throttled';const r=await run();assert.equal(r.youtubeNoshowsHidden,1);assert.equal(r.checked,0);assert.equal(quotaCalls,1);assert.equal(calls,1);assert.equal(f.requests.length,0);assert.equal(f.pgCalls,0);
  });
  await t.test('actual partial refresh rescues no-shows, hides gone IDs and preserves unrelated live streams',async()=>{
   await setup();await seed(10);await seed(11);await seed(12,{status:'live'});await seed(13,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(8*D),updated_at:ago(2*D)});await seed(14,{is_hidden:true,hidden_reason:'youtube_no_show',scheduled_start_at:ago(9*D),updated_at:ago(2*D)});
   f.fetch=async(ids,options)=>{assert.equal(ids.length,4);assert.ok(options.signal);return [sample(10,{status:'live',actualStartAt:new Date(ago(H))}),sample(13,{scheduledStartAt:new Date(ago(-D))}),sample(14,{status:'ended',actualStartAt:new Date(ago(8*D)),actualEndAt:new Date(ago(8*D-H)),hasArchive:true}),sample(999)];};
   const result=await run({signal:new AbortController().signal});assert.deepEqual(result,{checked:4,resolved:3,hidden:1,twitchSegmentsHidden:0,youtubeNoshowsHidden:0});assert.equal(f.requests.length,1);assert.equal(f.pgCalls,0);const rows=(await d1.prepare('SELECT id,status,is_hidden,hidden_reason FROM public__stream ORDER BY id').all()).results;assert.equal(rows.length,5);assert.equal(rows.find(r=>r.id===id(12)).status,'live');for(const n of [10,13,14])assert.equal(rows.find(r=>r.id===id(n)).is_hidden,0);assert.equal(rows.find(r=>r.id===id(11)).hidden_reason,'upstream_gone');assert.equal(calls,4);
   t.diagnostic(JSON.stringify({case:'actual-four-ID-repair',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),responseBytes:bytes}));
  });
  await t.test('actual caller caps a single provider batch at fifty and applies source backoff',async()=>{
   await setup();for(let n=10;n<65;n++)await seed(n,{scheduled_start_at:ago(4*H+n)});const r=await run({limit:10000});assert.equal(r.checked,50);assert.equal(r.hidden,50);assert.equal(f.requests.length,1);assert.equal(f.requests[0].ids.length,50);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream WHERE is_hidden=0').first()).n,5);assert.equal(f.pgCalls,0);
  });
  await t.test('provider failure and cancellation leave unfinished rows eligible without false completion',async()=>{
   await setup();await seed(10);f.fetch=async()=>{throw Error('synthetic provider failure');};await assert.rejects(run(),/synthetic provider failure/);await compare();assert.equal(calls,2);
   await setup();await seed(10);const ac=new AbortController();ac.abort();await assert.rejects(run({signal:ac.signal}));assert.equal(calls,0);assert.equal(quotaCalls,0);assert.equal(f.pgCalls,0);
   const mid=new AbortController();f.fetch=async()=>{mid.abort();return [sample(10,{status:'live',actualStartAt:new Date(ago(H))})];};await assert.rejects(run({signal:mid.signal}));await compare();assert.equal(calls,2);
  });
 }finally{await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});delete globalThis.__scheduledRepair;}
});
