import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const wr=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(wr.resolve('wrangler/package.json')),{build}=tools('esbuild');
const dbRequire=createRequire(new URL('../../packages/db/package.json',import.meta.url)),{PGlite}=dbRequire('@electric-sql/pglite');
const NOW='2026-09-28T14:30:00.000Z',DAY='2026-09-28',clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')",clockMS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),key=n=>'UC'+String(n).padStart(22,'0'),quote=s=>'"'+s.replaceAll('"','""')+'"';
const names=['clip_video_talent','clip_video','websub_event','clip_channel','stream_collaborator','stream','channel_platform_link','channel','youtube_status_control','youtube_admission_day','youtube_quota_usage','clip_rss_fallback_budget'];
const upload=(n=1,channel=key(1))=>({videoId:'c'+String(n).padStart(10,'0'),title:'切り抜き',description:'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=source00123',thumbnailUrl:null,publishedAt:'2026-09-12T00:00:00Z',channelId:channel,channelTitle:'clipper',durationSeconds:45,aspectRatio:9/16,defaultLanguage:'ja',defaultAudioLanguage:'ja',isLivestream:false,viewCount:null});
async function oracle(){const pg=new PGlite();try{
 for(const e of catalog.enums)await pg.exec(`CREATE TYPE ${quote(e.name)} AS ENUM (${e.labels.map(v=>"'"+v+"'").join(',')})`);
 for(const t of catalog.tables.filter(t=>t.schema==='public'&&names.includes(t.name))){const defs=t.columns.map(c=>`${quote(c.name)} ${c.type}${c.nullable?'':' NOT NULL'}${c.default?' DEFAULT '+c.default.replaceAll(/\b(?:clock_timestamp|now)\(\)/g,"'"+NOW+"'::timestamptz"):''}`);for(const c of t.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);await pg.exec(`CREATE TABLE ${quote(t.name)} (${defs.join(',')})`);for(const i of t.indexes.filter(i=>i.unique&&!t.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);}
 return pg;
}catch(e){await pg.close();throw e;}}

test('actual clip RSS/push/daily jobs and maintenance with native storage',async t=>{
 const f={now:Date.parse(NOW),pgCalls:0,db:null,allowPg:false,requests:[],feeds:new Map(),feedCalls:[],details:new Map(),uploads:new Map(),profiles:new Map(),revalidations:[],sleeps:[],logs:[],beforeRequest:async()=>{},beforeBatch:null};globalThis.__clipJobsFixture=f;
 const dir=mkdtempSync(join(tmpdir(),'d1-clip-jobs-'));let mf,pg;
 try{
  const code=await build({stdin:{resolveDir:root,contents:`export {runSweepClips} from './apps/worker/src/cli/sweep-clips.ts';export {runPollClips} from './apps/worker/src/cli/poll-clips.ts';export {drainClipPushes} from './apps/worker/src/lib/clip/push-drain.ts';export {reattributeOrphanClips,revisitNonRosterClips,resetClipAliasCache} from './apps/worker/src/lib/clip/talent.ts';export {createD1ClipJobsStore} from './apps/worker/src/lib/clip/d1-jobs.ts';export {resetClipRssFallbackCooldown,fetchClipRssFallback} from './apps/worker/src/lib/clip/rss-fallback.ts';export {resetClipRssFallbackBudget,createClipRssFallbackBudget} from './apps/worker/src/lib/clip/rss-fallback-budget.ts';export {resetClipQuotaAllowance,ClipQuotaDeferred} from './apps/worker/src/lib/clip/quota.ts';export {drizzle} from 'drizzle-orm/pglite';export {PlatformError} from '@tsukimi/platform';`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules'],define:{'process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"'},banner:{js:`import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__clipJobsFixture.now]));}static now(){return globalThis.__clipJobsFixture.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};`},plugins:[{name:'offline-jobs',setup(b){
   b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?db$/},a=>a.importer.includes('/apps/worker/')?{path:'db',namespace:'fixture'}:undefined);
   b.onResolve({filter:/\/log$/},a=>a.importer.includes('/apps/worker/')?{path:'log',namespace:'fixture'}:undefined);
   b.onResolve({filter:/\/clip-rss$/},()=>({path:'rss',namespace:'fixture'}));b.onResolve({filter:/\/revalidate$/},()=>({path:'revalidate',namespace:'fixture'}));b.onResolve({filter:/clip-language-model$/},()=>({path:'model',namespace:'fixture'}));b.onResolve({filter:/^@tsukimi\/platform$/},()=>({path:'platform',namespace:'fixture'}));
   b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:a.path==='db'?`export function db(){const f=globalThis.__clipJobsFixture;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}export function closeDb(){}`:a.path==='log'?`export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...args)=>globalThis.__clipJobsFixture.logs.push({level:k,args})]));export async function sleep(ms){globalThis.__clipJobsFixture.sleeps.push(ms);}`:a.path==='rss'?`export async function fetchClipRss(key,options){const f=globalThis.__clipJobsFixture;options.signal?.throwIfAborted();f.feedCalls.push({key,bustCache:options.bustCache??false});return {entries:f.feeds.has(key)?f.feeds.get(key):null};}`:a.path==='revalidate'?`export async function pushRevalidate(tags){globalThis.__clipJobsFixture.revalidations.push(tags);}`:a.path==='model'?`export async function predictClipLanguage(){return [];}`:`export * from './packages/platform/src/index.ts';async function request(kind,ids,opts){const f=globalThis.__clipJobsFixture;opts.signal?.throwIfAborted();await opts.beforeRequest?.(1);await f.beforeRequest(kind,ids);f.requests.push({kind,ids});}export const youtubeAdapter={async fetchVideosByIds(ids,opts){await request('videos',ids,opts);const f=globalThis.__clipJobsFixture;return new Map(ids.flatMap(id=>f.details.has(id)?[[id,f.details.get(id)]]:[]));},async fetchUploads(id,opts){await request('uploads',[id],opts);return globalThis.__clipJobsFixture.uploads.get(id)??[];},async fetchChannelProfiles(ids,opts){await request('profiles',ids,opts);return globalThis.__clipJobsFixture.profiles;}};`}));
  }}]});writeFileSync(join(dir,'runtime.mjs'),code.outputFiles[0].text);const runtime=await import(pathToFileURL(join(dir,'runtime.mjs')).href);
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'clip-jobs',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'clip-jobs-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();pg=await oracle();const pgDb=runtime.drizzle(pg);f.db=new Proxy(pgDb,{get(target,p,receiver){if(p==='execute')return async query=>(await target.execute(query)).rows;return Reflect.get(target,p,receiver);}});
  let calls=0,metrics=[],responseBytes=0,lostAck=false;const originals=new WeakMap();const wrap=(s,q)=>{const w={bind:(...v)=>wrap(s.bind(...v),q),all:async()=>{calls++;const r=await s.all();metrics.push(r.meta);return r;},run:async()=>{calls++;const r=await s.run();metrics.push(r.meta);return r;},raw:async()=>{calls++;const r=await s.all();metrics.push(r.meta);return r.results.map(Object.values);}};originals.set(w,s);return w;};
  const binding={prepare:q=>wrap(d1.prepare(q.replaceAll(clockMS,String(f.now)).replaceAll(clock,"'"+new Date(f.now).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z')+"'")),q),batch:async stmts=>{calls++;if(f.beforeBatch){const hook=f.beforeBatch;f.beforeBatch=null;await hook();}const r=await d1.batch(stmts.map(s=>originals.get(s)));metrics.push(...r.map(x=>x.meta));responseBytes+=Buffer.byteLength(JSON.stringify(r));if(lostAck)throw Error('fixture lost batch acknowledgement');return r;}};
  let store;const signal=()=>new AbortController().signal;
  const both=async(sql,params=[])=>{await pg.query(sql,params);await d1.prepare(sql.replaceAll(/\$(\d+)/g,'?$1').replaceAll(new RegExp('\\b('+names.join('|')+')\\b','g'),'public__$1').replaceAll(/\btrue\b/g,'1').replaceAll(/\bfalse\b/g,'0')).bind(...params.map(v=>typeof v==='boolean'?Number(v):typeof v==='string'&&/^\d{4}-.*T.*\.\d{3}Z$/.test(v)?v.replace(/\.(\d{3})Z$/,'.$1000Z'):v)).run();};
  const seedChannel=async n=>both("INSERT INTO clip_channel(id,platform_channel_id,display_name,review_status,avatar_url,last_polled_at,last_rss_polled_at)VALUES($1,$2,$3,'approved','fixture',NULL,NULL)",[id(100+n),key(n),'clipper'+n]);
  const event=async(n,ch=1,video=upload(n).videoId,at=NOW)=>both("INSERT INTO websub_event(id,platform,platform_channel_id,platform_video_id,received_at)VALUES($1,'youtube',$2,$3,$4)",[id(1000+n),key(ch),video,at]);
  const setup=async()=>{for(const n of names)await d1.prepare('DELETE FROM public__'+n).run();await pg.exec('TRUNCATE '+names.join(','));f.now=Date.parse(NOW);f.pgCalls=0;f.allowPg=false;f.requests=[];f.feedCalls=[];f.feeds.clear();f.details.clear();f.uploads.clear();f.profiles.clear();f.revalidations=[];f.sleeps=[];f.logs=[];f.beforeRequest=async()=>{};f.beforeBatch=null;calls=0;metrics=[];responseBytes=0;lostAck=false;runtime.resetClipAliasCache();runtime.resetClipQuotaAllowance();runtime.resetClipRssFallbackBudget();runtime.resetClipRssFallbackCooldown();store=runtime.createD1ClipJobsStore(binding);
   for(const [n,slug,name] of [[2,'yumeno-akari','夢野あかり'],[3,'approved-talent','Approved'],[4,'pending-talent','Pending']])await both("INSERT INTO channel(id,slug,display_name,primary_platform,review_status)VALUES($1,$2,$3,'youtube','approved')",[id(n),slug,name]);
   await pg.query("UPDATE channel SET aliases=ARRAY['夢野あかり'] WHERE id=$1",[id(2)]);await d1.prepare('UPDATE public__channel SET aliases=? WHERE id=?').bind('["夢野あかり"]',id(2)).run();await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'youtube','source00123','Source','ended')",[id(5),id(2)]);await both("INSERT INTO youtube_status_control(id,mode,strict_since)VALUES(true,'fallback',$1)",[DAY]);await both('INSERT INTO youtube_admission_day(usage_date,ordinary,status,search)VALUES($1,0,0,0)',[DAY]);};
  const clip=async(n,over={})=>{const columns={id:id(2000+n),clip_channel_id:id(101),platform_video_id:'c'+String(n).padStart(10,'0'),title:over.title??'orphan',source_platform:over.platform??'twitch',source_platform_video_id:over.video??'2870300563',status:over.status??'visible',created_at:over.created??NOW,...(over.sourceChannelId?{source_channel_id:over.sourceChannelId}:{})};await both(`INSERT INTO clip_video(${Object.keys(columns).join(',')})VALUES(${Object.keys(columns).map((_,i)=>'$'+(i+1)).join(',')})`,Object.values(columns));};
  const snapshot=async()=>({clips:(await d1.prepare('SELECT id,source_stream_id,source_channel_id,attribution_method,status FROM public__clip_video ORDER BY id').all()).results,talents:(await d1.prepare('SELECT clip_video_id,channel_id,is_primary FROM public__clip_video_talent ORDER BY clip_video_id,channel_id').all()).results});

  await t.test('RSS continues under exhausted optional quota, preserves spacing and stamps failed feeds',async()=>{
   await setup();await seedChannel(1);await seedChannel(2);await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50000').run();f.feeds.set(key(1),[upload()]);await runtime.runSweepClips({signal:signal(),store});assert.equal(f.pgCalls,0);assert.equal(f.feedCalls.length,2);assert.ok(f.feedCalls.every(x=>!x.bustCache));assert.deepEqual(f.sleeps,[1000,1000]);assert.deepEqual(f.requests,[]);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_channel WHERE last_rss_polled_at IS NOT NULL').first()).n,2);assert.deepEqual(f.revalidations,[['clips']]);
  });
  await t.test('push fallback commits native budget before API, reuses metadata and keeps unseen work pending',async()=>{
   await setup();await seedChannel(1);await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id,last_polled_at)VALUES($1,$2,'youtube',$3,$4)",[id(20),id(2),key(1),NOW]);await event(1);await event(2);await event(3,1,upload(3).videoId,'2026-09-28T14:00:00.000Z');f.details.set(upload().videoId,upload());f.beforeRequest=async()=>assert.equal((await d1.prepare('SELECT units_reserved FROM public__clip_rss_fallback_budget').first()).units_reserved,1);
   const out=await runtime.drainClipPushes({signal:signal(),store});assert.deepEqual(out,{events:3,channels:1,inserted:1,deferred:1});assert.equal(f.pgCalls,0);assert.equal(f.requests.length,1);assert.equal(f.requests[0].kind,'videos');assert.equal(f.feedCalls[0].bustCache,true);assert.equal((await d1.prepare('SELECT last_polled_at FROM public__channel_platform_link').first()).last_polled_at,null);assert.equal((await d1.prepare('SELECT count(*) n FROM public__websub_event WHERE processed_at IS NOT NULL').first()).n,2);assert.deepEqual(f.revalidations,[['clips']]);
  });
  await t.test('failed clip writes leave push events pending instead of treating seen feed entries as settled',async()=>{
   await setup();await seedChannel(1);await event(1);f.feeds.set(key(1),[upload()]);f.details.set(upload().videoId,upload());await d1.prepare("CREATE TRIGGER fail_link BEFORE INSERT ON public__clip_video_talent BEGIN SELECT RAISE(ABORT,'fixture link failure');END").run();try{await runtime.drainClipPushes({signal:signal(),store});assert.equal((await d1.prepare('SELECT processed_at FROM public__websub_event').first()).processed_at,null);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,0);assert.equal(f.pgCalls,0);}finally{await d1.prepare('DROP TRIGGER fail_link').run();}
  });
  await t.test('push feeds remain capped at ten channels while source selection and settlement remain bounded',async()=>{
   await setup();for(let n=1;n<=12;n++){await seedChannel(n);await event(n,n);f.feeds.set(key(n),[]);}const out=await runtime.drainClipPushes({signal:signal(),store});assert.equal(out.events,12);assert.equal(f.feedCalls.length,10);assert.equal(f.requests.length,0);assert.equal((await d1.prepare('SELECT count(*) n FROM public__websub_event WHERE processed_at IS NULL').first()).n,12);assert.equal(f.pgCalls,0);
  });
  await t.test('RSS recovery retains ten slots and six-hour channel cooldowns, with native parent admission',async()=>{
   await setup();for(let n=1;n<=12;n++)await seedChannel(n);await runtime.runSweepClips({signal:signal(),store});assert.equal(f.requests.filter(r=>r.kind==='uploads').length,10);assert.equal((await d1.prepare('SELECT units_reserved,sweep_units_reserved FROM public__clip_rss_fallback_budget').first()).units_reserved,10);f.requests=[];await runtime.runSweepClips({signal:signal(),store});assert.equal(f.requests.filter(r=>r.kind==='uploads').length,2);assert.equal(f.pgCalls,0);
  });
  await t.test('native recovery reservations serialize shared denials and never refund committed spend',async()=>{
   await setup();let parentCalls=0;const parent={async beforeRequest(){parentCalls++;throw new runtime.ClipQuotaDeferred('quota');}};const out=await Promise.allSettled(Array.from({length:10},()=>runtime.createClipRssFallbackBudget(store.recovery,'sweep',parent).beforeRequest(1)));assert.ok(out.every(r=>r.status==='rejected'));assert.equal(parentCalls,1);assert.equal((await d1.prepare('SELECT units_reserved FROM public__clip_rss_fallback_budget').first()).units_reserved,1);
   runtime.resetClipRssFallbackBudget();await d1.prepare('UPDATE public__clip_rss_fallback_budget SET units_reserved=299').run();const allowed={async beforeRequest(){}};const last=await Promise.allSettled([1,2].map(()=>runtime.createClipRssFallbackBudget(store.recovery,'push',allowed).beforeRequest(1)));assert.equal(last.filter(r=>r.status==='fulfilled').length,1);assert.equal((await d1.prepare('SELECT units_reserved FROM public__clip_rss_fallback_budget').first()).units_reserved,300);
  });
  await t.test('a shared native quota snapshot is cached and optional budgets share local reservations across jobs',async()=>{
   await setup();const before=calls;const a=await store.quotaSnapshot(),b=await store.quotaSnapshot();assert.equal(a.mode,'normal');assert.deepEqual(a,b);assert.equal(calls-before,1);f.now+=30001;await store.quotaSnapshot();assert.equal(calls-before,2);await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50000').run();f.now+=30001;assert.equal((await store.quotaSnapshot()).mode,'stop');await assert.rejects(store.createBudget(1).beforeRequest(1),/quota/);assert.equal(f.pgCalls,0);
  });
  await t.test('concurrent native job budgets share the same in-process reservation ceiling',async()=>{
   await setup();await store.createBudget().beforeRequest(31200);await store.createBudget().beforeRequest(16799);const results=await Promise.allSettled([store.createBudget(1).beforeRequest(1),store.createBudget(1).beforeRequest(1)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(f.pgCalls,0);assert.equal(calls,1);
  });
  await t.test('daily job demotes an unlicensed channel without deleting clips and performs native maintenance',async()=>{
   await setup();await seedChannel(1);const u={...upload(),description:'https://www.youtube.com/watch?v=source00123'};f.uploads.set('UU'+key(1).slice(2),[u]);f.details.set(u.videoId,u);await runtime.runPollClips({signal:signal(),store});assert.equal((await d1.prepare('SELECT review_status FROM public__clip_channel').first()).review_status,'pending');assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video').first()).n,1);assert.equal(f.pgCalls,0);assert.deepEqual(f.revalidations,[['clips']]);
  });
  await t.test('daily optional jobs stop before provider calls when the native quota snapshot is exhausted',async()=>{
   await setup();await seedChannel(1);await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50000').run();await runtime.runPollClips({signal:signal(),store});assert.deepEqual(f.requests,[]);assert.equal(f.pgCalls,0);assert.equal((await d1.prepare('SELECT last_polled_at FROM public__clip_channel').first()).last_polled_at,null);
  });
  await t.test('orphan repair matches the actual PostgreSQL function, with source platform and approved-only talents',async()=>{
   await setup();await seedChannel(1);await clip(1);await both("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status)VALUES($1,$2,'youtube','2870300563','collision','ended'),($3,$4,'twitch','2870300563','correct','ended')",[id(6),id(4),id(7),id(2)]);await both("INSERT INTO stream_collaborator(stream_id,raw_name,matched_channel_id,confidence,review_status)VALUES($1,'approved',$2,1,'approved'),($1,'pending',$3,1,'pending')",[id(7),id(3),id(4)]);
   f.allowPg=true;const expected=await runtime.reattributeOrphanClips(500);f.allowPg=false;assert.equal(await runtime.reattributeOrphanClips(500,{store}),expected);const native=await snapshot();assert.deepEqual(native.clips,(await pg.query('SELECT id,source_stream_id,source_channel_id,attribution_method,status FROM clip_video ORDER BY id')).rows);assert.deepEqual(native.talents.map(r=>({...r,is_primary:!!r.is_primary})),(await pg.query('SELECT clip_video_id,channel_id,is_primary FROM clip_video_talent ORDER BY clip_video_id,channel_id')).rows);assert.equal(await runtime.reattributeOrphanClips(500,{store}),0);
  });
  await t.test('repair LIMIT applies after resolvable matching; concurrent repair and failed links remain atomic',async()=>{
   await setup();await seedChannel(1);for(let n=1;n<=501;n++)await clip(n,{video:'unresolved'+n,created:'2026-09-01T00:00:00.000Z'});await clip(502,{platform:'youtube',video:'source00123'});const result=await Promise.all([store.repairOrphans(500),store.repairOrphans(500)]);assert.equal(result.reduce((a,b)=>a+b,0),1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video WHERE source_stream_id IS NULL').first()).n,501);
   await setup();await seedChannel(1);await clip(1,{platform:'youtube',video:'source00123'});await d1.prepare("CREATE TRIGGER fail_repair BEFORE INSERT ON public__clip_video_talent BEGIN SELECT RAISE(ABORT,'fixture repair failure');END").run();try{await assert.rejects(store.repairOrphans(500),/fixture repair failure/);assert.equal((await d1.prepare('SELECT source_stream_id FROM public__clip_video').first()).source_stream_id,null);}finally{await d1.prepare('DROP TRIGGER fail_repair').run();}lostAck=true;await assert.rejects(store.repairOrphans(500),/lost batch/);lostAck=false;assert.equal(await store.repairOrphans(500),0);
  });
  await t.test('five hundred orphan repairs stay in one atomic batch and leave later candidates pending',async()=>{
   await setup();await seedChannel(1);await d1.prepare(`WITH RECURSIVE n(i)AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<501)
     INSERT INTO public__clip_video(id,clip_channel_id,platform_video_id,title,source_platform,source_platform_video_id,created_at)
     SELECT '10000000-0000-4000-8000-'||printf('%012d',i),?,'repair'||i,'clip','youtube','source00123',? FROM n`).bind(id(101),NOW.replace('.000Z','.000000Z')).run();
   calls=0;metrics=[];responseBytes=0;assert.equal(await store.repairOrphans(500),500);assert.equal(calls,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video WHERE source_stream_id IS NULL').first()).n,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video_talent').first()).n,500);t.diagnostic(JSON.stringify({case:'500-orphan-repairs',calls,rowsRead:metrics.reduce((n,m)=>n+m.rows_read,0),rowsWritten:metrics.reduce((n,m)=>n+m.rows_written,0),responseBytes}));
  });
  await t.test('title revisit traverses bounded pages, honors dry-run and retains original eligibility',async()=>{
   await setup();await seedChannel(1);for(let n=1;n<=201;n++)await clip(n,{status:'hidden',title:n===1||n===201?'夢野あかりの切り抜き':'unrelated'});await clip(202,{status:'hidden',title:'夢野あかり',sourceChannelId:id(2)});const before=calls;assert.deepEqual(await runtime.revisitNonRosterClips({store,dryRun:true}),{examined:201,restored:2});assert.equal((await d1.prepare("SELECT count(*) n FROM public__clip_video WHERE status='visible'").first()).n,0);assert.ok(calls-before<=4);assert.deepEqual(await runtime.revisitNonRosterClips({store}),{examined:201,restored:2});assert.equal((await d1.prepare('SELECT status FROM public__clip_video WHERE id=?').bind(id(2202)).first()).status,'hidden');assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video_talent').first()).n,2);assert.equal(f.pgCalls,0);
  });
  await t.test('title restoration rechecks a changed candidate and rolls back visibility when linking fails',async()=>{
   await setup();await seedChannel(1);await clip(1,{status:'hidden',title:'夢野あかり'});f.beforeBatch=()=>d1.prepare("UPDATE public__clip_video SET title='changed unrelated'").run();assert.deepEqual(await store.revisitHidden(),{examined:1,restored:0});assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video_talent').first()).n,0);await d1.prepare("UPDATE public__clip_video SET title='夢野あかり'").run();await d1.prepare("CREATE TRIGGER fail_revisit BEFORE INSERT ON public__clip_video_talent BEGIN SELECT RAISE(ABORT,'fixture revisit failure');END").run();try{await assert.rejects(store.revisitHidden(),/fixture revisit failure/);assert.equal((await d1.prepare('SELECT status FROM public__clip_video').first()).status,'hidden');}finally{await d1.prepare('DROP TRIGGER fail_revisit').run();}
  });
  // Worker request cadence (R3): clip memory, the YouTube link snapshot and grouped RSS stamps.
  const clipState=async()=>({
   videos:(await d1.prepare('SELECT platform_video_id,clip_channel_id,source_stream_id,source_channel_id,source_platform_video_id,attribution_method,status,detected_language,detected_language_source,language_confidence,language_classifier_version,license_number,is_short,duration_seconds,created_at,updated_at FROM public__clip_video ORDER BY platform_video_id').all()).results,
   talents:(await d1.prepare('SELECT v.platform_video_id,t.channel_id,t.is_primary FROM public__clip_video_talent t JOIN public__clip_video v ON v.id=t.clip_video_id ORDER BY 1,2').all()).results,
   // clip_channel.updated_at is also written by a schema trigger on the real clock, so it is not compared.
   channels:(await d1.prepare('SELECT id,language,language_source,language_confidence,language_classifier_version,last_upload_at,license_verified_at,last_rss_polled_at FROM public__clip_channel ORDER BY id').all()).results,
  });
  await t.test('grouped RSS stamps are one bounded statement whose lost acknowledgement is not retried',async()=>{
   await setup();for(let n=1;n<=3;n++)await seedChannel(n);const at=new Date(f.now);calls=0;
   for(const bad of [[],Array.from({length:91},(_,i)=>id(5000+i)),['not-a-uuid'],[id(101),id(101)]])await assert.rejects(store.stampRssMany(bad,at),/stamp|uuid|bound|limit/i);
   assert.equal(calls,0,'invalid input sends nothing');
   await store.stampRssMany([id(101),id(102),id(999)],at);assert.equal(calls,1,'one batch');
   const stamped=async()=>(await d1.prepare('SELECT id,last_rss_polled_at FROM public__clip_channel ORDER BY id').all()).results.map(r=>[r.id,r.last_rss_polled_at]);
   const stampText=NOW.replace(/\.(\d{3})Z$/,'.$1000Z');
   assert.deepEqual(await stamped(),[[id(101),stampText],[id(102),stampText],[id(103),null]]);
   await store.stampRssMany(Array.from({length:90},(_,i)=>i===0?id(103):id(6000+i)),at);assert.equal(calls,2,'ninety ids are one batch');
   await d1.prepare('UPDATE public__clip_channel SET last_rss_polled_at=NULL').run();
   lostAck=true;calls=0;await assert.rejects(store.stampRssMany([id(101)],at),/lost batch|acknowledgement/);lostAck=false;
   assert.equal(calls,1,'a lost acknowledgement is never retried');assert.equal((await stamped())[0][1],stampText,'the unconfirmed stamp may have committed');assert.equal(f.pgCalls,0);
  });
  await t.test('the YouTube link snapshot is one bounded read, cached until reset or older than the caller allows',async()=>{
   await setup();await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,'youtube',$3),($4,$5,'twitch',$6)",[id(21),id(2),key(50),id(22),id(3),'twitch-3']);calls=0;
   const a=await store.youtubeLinks(),b=await store.youtubeLinks();assert.equal(calls,1);assert.equal(a.revision,b.revision);assert.deepEqual([...a.map],[[key(50),id(2)]]);
   f.now+=299999;await store.youtubeLinks(undefined,{maxAgeMs:300000});assert.equal(calls,1,'reused under five minutes');
   f.now+=1;const c=await store.youtubeLinks(undefined,{maxAgeMs:300000});assert.equal(calls,2,'read again at five minutes');assert.equal(c.revision,a.revision);
   store.resetCaches();await store.youtubeLinks();assert.equal(calls,3,'reset clears it');
   await d1.prepare(`WITH RECURSIVE n(i)AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
     INSERT INTO public__channel_platform_link(id,channel_id,platform,platform_channel_id) SELECT '20000000-0000-4000-8000-'||printf('%012d',i),?,'youtube','UCbulk'||i FROM n`).bind(id(2)).run();
   store.resetCaches();calls=0;assert.equal(await store.youtubeLinks(),null,'more than 2,000 links is an overflow, not an error');assert.equal(calls,1);assert.equal(f.pgCalls,0);
  });
  await t.test('sweeps over identical feeds: the repeat sends only the fixed statements and ends in the memory-off state',async()=>{
   const run=async memoryOn=>{
    await setup();if(!memoryOn)process.env.CLIP_FEED_MEMORY='off';
    try{
     for(const n of [1,2,3])await seedChannel(n);
     f.feeds.set(key(1),[upload(1)]);f.feeds.set(key(2),[upload(2,key(2))]);f.feeds.set(key(3),[]);for(const u of [upload(1),upload(2,key(2))])f.details.set(u.videoId,u);
     const sweeps=[];for(let i=0;i<3;i++){calls=0;f.requests=[];await runtime.runSweepClips({signal:signal(),store});sweeps.push({calls,requests:f.requests.length});}
     return {sweeps,state:await clipState(),done:f.logs.filter(l=>l.args[0]==='sweep-clips: done').map(l=>l.args[1])};
    }finally{delete process.env.CLIP_FEED_MEMORY;}
   };
   const on=await run(true),off=await run(false);
   t.diagnostic(JSON.stringify({case:'three-sweeps',memory:on.sweeps,memoryOff:off.sweeps}));
   assert.deepEqual(on.state,off.state,'the memory changes no stored outcome');assert.equal(on.state.videos.length,2);
   assert.deepEqual(on.sweeps[2],{calls:5,requests:0},'selection, aliases, roster tokens, link snapshot and one stamp batch');
   assert.equal(on.done[2].settledSkips,3);assert.ok(off.sweeps[2].calls>on.sweeps[2].calls);assert.equal(off.done[2].settledSkips,undefined);assert.equal(f.pgCalls,0);
  });
  await t.test('two sweeps over identical feeds holding rejected unstored uploads: the repeat sends only the fixed statements and no YouTube admission',async()=>{
   // Never stored: no source link; a source whose owner is not linked; a Twitch source missing from the stream table.
   const noSource={...upload(11),description:'ぶいすぽっ！許諾番号：12712\n切り抜きです'},outside={...upload(12),description:'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=outside0001',title:'other group'},twitch={...upload(13,key(2)),description:'ぶいすぽっ！許諾番号：12712\n元配信 https://www.twitch.tv/videos/2870300563',title:'other group'};
   const run=async memoryOn=>{
    await setup();if(!memoryOn)process.env.CLIP_FEED_MEMORY='off';
    try{
     for(const n of [1,2])await seedChannel(n);
     f.feeds.set(key(1),[noSource,outside]);f.feeds.set(key(2),[twitch]);for(const u of [noSource,outside,twitch])f.details.set(u.videoId,u);f.details.set('outside0001',{...upload(),videoId:'outside0001',channelId:'UCothergroup'});
     let admissions=0;const createBudget=store.createBudget;store.createBudget=(...a)=>{const b=createBudget(...a);return {beforeRequest:async u=>{admissions++;return b.beforeRequest(u);}};};
     const sweeps=[];for(let i=0;i<2;i++){calls=0;f.requests=[];admissions=0;await runtime.runSweepClips({signal:signal(),store});sweeps.push({calls,requests:f.requests.length,admissions});}
     return {sweeps,state:await clipState(),done:f.logs.filter(l=>l.args[0]==='sweep-clips: done').map(l=>l.args[1])};
    }finally{delete process.env.CLIP_FEED_MEMORY;}
   };
   const on=await run(true),off=await run(false);
   t.diagnostic(JSON.stringify({case:'rejected-uploads-two-sweeps',memory:on.sweeps,memoryOff:off.sweeps}));
   assert.deepEqual(on.done.map(d=>[d.skippedNoSource,d.skippedNotRoster,d.inserted]),[[1,2,0],[0,0,0]]);
   assert.deepEqual(on.sweeps[1],{calls:5,requests:0,admissions:0},'selection, aliases, roster tokens, link snapshot and one stamp batch; no provider call or admission');
   assert.equal(on.done[1].settledSkips,2);
   assert.deepEqual(off.done.map(d=>[d.skippedNoSource,d.skippedNotRoster,d.inserted]),[[1,2,0],[1,2,0]]);
   assert.ok(off.sweeps[1].requests>0&&off.sweeps[1].admissions>0&&off.sweeps[1].calls>on.sweeps[1].calls);
   assert.deepEqual(on.state,off.state,'the memory changes no stored outcome');assert.equal(on.state.videos.length,0);assert.equal(f.pgCalls,0);
  });
  await t.test('a link added between sweeps is attributed on the next sweep',async()=>{
   await setup();await seedChannel(1);const outside={...upload(9),description:'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=outside0001',title:'other group'};
   f.feeds.set(key(1),[outside]);f.details.set(outside.videoId,outside);f.details.set('outside0001',{...upload(),videoId:'outside0001',channelId:'UCnewtalent'});
   const sourceLookups=()=>f.requests.filter(r=>r.kind==='videos'&&r.ids.includes('outside0001')).length;
   await runtime.runSweepClips({signal:signal(),store});assert.equal((await clipState()).videos.length,0);assert.equal(sourceLookups(),1);
   await runtime.runSweepClips({signal:signal(),store});assert.equal(sourceLookups(),1,'the settled pass is not asked again');
   await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,'youtube','UCnewtalent')",[id(21),id(3)]);
   await runtime.runSweepClips({signal:signal(),store});assert.equal(sourceLookups(),2);
   const state=await clipState();assert.equal(state.videos.length,1);assert.equal(state.videos[0].source_channel_id,id(3));assert.deepEqual(state.talents.map(r=>r.channel_id),[id(3)]);assert.equal(f.pgCalls,0);
  });
  // Review round 2 (P2): the push drain reuses the link snapshot for up to five minutes. It is read at 0 s; source S's
  // owner is linked to member A at 60 s; a push at 120 s brings a clip of S whose title names member B. Stored with
  // title-only attribution the clip would stay wrong for good, so before storing a clip on a cached "not on roster"
  // answer ingest makes the memory-off owner lookup once more (the D1 findYouTubeChannel twin). No YouTube call is added.
  for(const withVerdict of [true,false])await t.test(`a push drain on a reused link snapshot attributes an owner linked since exactly as with the memory off (${withVerdict?'remembered verdict':'plain snapshot miss'})`,async()=>{
   const owner=key(77),S='sourceS0001',link=v=>'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v='+v;
   const rejected={...upload(21,key(2)),description:link(S),title:'other group'},storedSource=upload(22,key(2)),named={...upload(23),description:link(S),title:'夢野あかり 切り抜き'};
   const run=async(memoryOn,withVerdict)=>{
    await setup();if(!memoryOn)process.env.CLIP_FEED_MEMORY='off';
    try{
     for(const n of [1,2])await seedChannel(n);
     // 0 s, channel 2: with a verdict, a clip of S naming nobody (rejected while S is unlinked); without, a clip of a stored stream.
     const first=withVerdict?rejected:storedSource;
     f.feeds.set(key(2),[first]);for(const u of [first,named])f.details.set(u.videoId,u);f.details.set(S,{...upload(),videoId:S,channelId:owner});
     let lookups=0,admissions=0;const find=store.findYouTubeChannel;store.findYouTubeChannel=async(...a)=>{lookups++;return find(...a);};
     const createBudget=store.createBudget;store.createBudget=(...a)=>{const b=createBudget(...a);return {beforeRequest:async u=>{admissions++;return b.beforeRequest(u);}};};
     const passes=[],drain=async()=>{lookups=0;admissions=0;calls=0;f.requests=[];await runtime.drainClipPushes({signal:signal(),store});passes.push({lookups,admissions,calls,requests:f.requests.map(r=>r.ids)});};
     await event(1,2,first.videoId,new Date(f.now).toISOString());await drain();
     f.now+=60000;await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,'youtube',$3)",[id(21),id(3),owner]);
     f.now+=60000;f.feeds.set(key(1),[named]);await event(2,1,named.videoId,new Date(f.now).toISOString());await drain();
     return {passes,state:await clipState()};
    }finally{delete process.env.CLIP_FEED_MEMORY;}
   };
   {
    const on=await run(true,withVerdict),off=await run(false,withVerdict);
    t.diagnostic(JSON.stringify({case:'reused-snapshot-new-link',withVerdict,memory:on.passes,memoryOff:off.passes}));
    assert.deepEqual(on.state,off.state,'the memory changes no stored outcome');
    const row=on.state.videos.find(v=>v.platform_video_id===named.videoId);
    assert.equal(row?.source_channel_id,id(3),'attributed to the newly linked owner A, not title-only');
    assert.deepEqual(on.state.talents.filter(r=>r.platform_video_id===named.videoId).map(r=>[r.channel_id,r.is_primary]),[[id(3),1]]);
    assert.equal(on.passes[0].lookups,0,'the 0 s pass stores nothing on a cached answer and makes no owner lookup');
    assert.equal(on.passes[1].lookups,1,'one direct owner lookup before storing the clip');
    assert.deepEqual(on.passes[1].requests,withVerdict?[[named.videoId]]:[[named.videoId],[S]],'no YouTube call is added');
    assert.deepEqual(off.passes[1].requests,[[named.videoId],[S]]);
    assert.equal(on.passes[1].admissions,on.passes[1].requests.length);assert.equal(f.pgCalls,0);
   }
  });
  // Review round 3 (P2): a POSITIVE snapshot answer can be stale too. The drain's snapshot (0 s) has source S's owner linked
  // to member A; at 60 s the link is removed, or corrected to member B; a push at 120 s brings a clip of S whose title names
  // B. Stored as A's the clip would stay wrong for good, so before storing a clip on any snapshot answer ingest makes the
  // memory-off owner lookup once (the D1 findYouTubeChannel twin) and decides on it. No YouTube call is added.
  for(const change of ['removed','corrected'])await t.test(`a push drain on a reused link snapshot follows a link ${change} since, exactly as with the memory off`,async()=>{
   const owner=key(77),S='sourceS0001',link=v=>'ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v='+v;
   const outside={...upload(21,key(2)),description:link('outside0001'),title:'other group'},storedSource=upload(22,key(2)),named={...upload(23),description:link(S),title:'夢野あかり 切り抜き'};
   const run=async memoryOn=>{
    await setup();if(!memoryOn)process.env.CLIP_FEED_MEMORY='off';
    try{
     for(const n of [1,2])await seedChannel(n);
     await both("INSERT INTO channel_platform_link(id,channel_id,platform,platform_channel_id)VALUES($1,$2,'youtube',$3)",[id(21),id(3),owner]);
     // 0 s, channel 2: a clip of a stored stream and a clip of an unlinked source naming nobody (rejected).
     f.feeds.set(key(2),[outside,storedSource]);for(const u of [outside,storedSource,named])f.details.set(u.videoId,u);
     f.details.set('outside0001',{...upload(),videoId:'outside0001',channelId:'UCothergroup'});f.details.set(S,{...upload(),videoId:S,channelId:owner});
     let lookups=0,admissions=0;const find=store.findYouTubeChannel;store.findYouTubeChannel=async(...a)=>{lookups++;return find(...a);};
     const createBudget=store.createBudget;store.createBudget=(...a)=>{const b=createBudget(...a);return {beforeRequest:async u=>{admissions++;return b.beforeRequest(u);}};};
     const passes=[],drain=async()=>{lookups=0;admissions=0;calls=0;f.requests=[];await runtime.drainClipPushes({signal:signal(),store});passes.push({lookups,admissions,calls,requests:f.requests.map(r=>r.ids)});};
     await event(1,2,storedSource.videoId,new Date(f.now).toISOString());await drain();
     f.now+=60000;await (change==='removed'?both('DELETE FROM channel_platform_link WHERE id=$1',[id(21)]):both('UPDATE channel_platform_link SET channel_id=$1 WHERE id=$2',[id(2),id(21)]));
     f.now+=60000;f.feeds.set(key(1),[named]);await event(2,1,named.videoId,new Date(f.now).toISOString());await drain();
     return {passes,state:await clipState()};
    }finally{delete process.env.CLIP_FEED_MEMORY;}
   };
   const on=await run(true),off=await run(false);
   t.diagnostic(JSON.stringify({case:'reused-snapshot-link-'+change,memory:on.passes,memoryOff:off.passes}));
   assert.deepEqual(on.state,off.state,'the memory changes no stored outcome');
   const row=on.state.videos.find(v=>v.platform_video_id===named.videoId);
   assert.equal(row?.source_channel_id,change==='removed'?null:id(2),change==='removed'?'no source channel once the link is gone':'attributed to the corrected owner B');
   assert.deepEqual(on.state.talents.filter(r=>r.platform_video_id===named.videoId).map(r=>[r.channel_id,r.is_primary]),[[id(2),1]]);
   assert.equal(on.passes[0].lookups,0,'a clip of a stored stream and a rejected upload make no owner lookup');
   assert.equal(on.passes[1].lookups,1,'one current-owner read before storing the clip');
   assert.deepEqual(on.passes[1].requests,[[named.videoId],[S]],'no YouTube call is added');assert.deepEqual(off.passes[1].requests,on.passes[1].requests);
   assert.equal(on.passes[1].admissions,on.passes[1].requests.length);assert.equal(f.pgCalls,0);
  });
  await t.test('aborted jobs and invalid limits dispatch neither database nor provider work',async()=>{
   await setup();const ctl=new AbortController();ctl.abort(Error('fixture shutdown'));for(const run of [()=>runtime.runSweepClips({signal:ctl.signal,store}),()=>runtime.runPollClips({signal:ctl.signal,store}),()=>runtime.drainClipPushes({signal:ctl.signal,store})])await assert.rejects(run,/shutdown/);assert.equal(calls,0);await assert.rejects(store.selectChannels('rss',601),/limit|bound/i);await assert.rejects(store.revisitHidden({limit:20001}),/limit|bound/i);assert.equal(calls,0);assert.equal(f.pgCalls,0);assert.deepEqual(f.requests,[]);
  });
 }finally{await mf?.dispose();await pg?.close();delete globalThis.__clipJobsFixture;rmSync(dir,{recursive:true,force:true});}
});
