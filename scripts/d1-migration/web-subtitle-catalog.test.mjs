import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {subtitleJobWaitingStatements} from './subtitle-job-waiting-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
for(const [name,hash]of Object.entries({'web-subtitle-catalog-source.ts':'19335a101d6d93aa8defb92e346ebaa54b34d80a8c59f14d45b7dc5719d57069','web-subtitle-queue-source.ts':'225c8404c7b775b91f1100c32612f34babef16bf954130e3a1f30da77357b467'}))assert.equal(createHash('sha256').update(readFileSync(root+'scripts/d1-migration/fixtures/'+name)).digest('hex'),hash);
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite'),id=n=>'ef000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"',now='2026-09-30T00:00:00.000000Z';
test('subtitle metadata and queue actual exports match frozen PostgreSQL source on workerd',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-subtitle-catalog-'),savedFetch=globalThis.fetch;let pg,mf,calls=0,reads=0,writes=0,bytes=0,mutate,charges=[];
 const f={pg:null,pgCalls:0,caches:[]};globalThis.__subtitleCatalog=f;
 try{
  globalThis.fetch=async()=>{throw Error('Unadmitted provider request')};
  const bundled=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export * as current from './apps/web/lib/subtitles/catalog.ts';export * as original from 'source:catalog';export * as queue from './apps/web/app/api/subtitles/queue/route.ts';export * as originalQueue from 'source:queue';export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';export {withQueryAbort} from './packages/db/src/query-abort.ts';export {parseArchiveFilters} from './apps/web/lib/streams/archive-filters.ts';`},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',banner:{js:`import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);const RealDate=globalThis.Date;class Date extends RealDate{constructor(...args){super(...(args.length?args:['${now}']));}static now(){return RealDate.parse('${now}');}}`},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^source:/},a=>({path:a.path.slice(7),namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/'+(a.path==='catalog'?'web-subtitle-catalog-source.ts':'web-subtitle-queue-source.ts'),'utf8'),loader:'ts',resolveDir:root+'apps/web/lib/subtitles'}));
   b.onResolve({filter:/^@\/lib\/subtitles\/catalog$/},a=>a.namespace==='source'?{path:'catalog',namespace:'source'}:null);
   const aliases={'@tsukimi/db':'db','@/lib/cached-query':'cache','next/server':'next',postgres:'pg'};
   b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({db:`export * from './packages/db/src/index.ts';export function getDb(){const f=globalThis.__subtitleCatalog;f.pgCalls++;if(!f.pg)throw Error('Forbidden PostgreSQL fallback');return f.pg}`,cache:'export function cachedQuery(fn,key,options){globalThis.__subtitleCatalog.caches.push({key,options});return fn}',next:'export const NextResponse={json:(body,init)=>Response.json(body,init)}',pg:'export default function(){throw Error("Forbidden PostgreSQL connection")}'})[a.path]}));
  }}]});writeFileSync(dir+'/runtime.mjs',bundled.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  pg=new PGlite();for(const en of catalog.enums)await pg.exec('CREATE TYPE '+q(en.name)+' AS ENUM('+en.labels.map(x=>"'"+x+"'").join(',')+')');
  for(const name of ['channel','stream','stream_classification','subtitle_track','subtitle_job_status','stream_collaborator','clip_video']){const table=catalog.tables.find(t=>t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');}
  await pg.exec(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$SELECT '${now}'::timestamptz$$;SET search_path=public,pg_catalog`);
  const pgDb=drizzle(pg),db=new Proxy(pgDb,{get(target,key){if(key==='execute')return async query=>(await target.execute(query)).rows;return Reflect.get(target,key,target);}}),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'subtitles',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'subtitle-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();await d1.batch(subtitleJobWaitingStatements.map(s=>d1.prepare(s)));
  const binding={prepare:sql=>d1.prepare(sql.replaceAll("'now'","'"+now+"'")),batch:async ss=>{calls++;const rs=await d1.batch(ss);for(const row of rs){reads+=row.meta.rows_read;writes+=row.meta.rows_written;}bytes+=Buffer.byteLength(JSON.stringify(rs));charges.push(...rs.map(r=>({reads:r.meta.rows_read,bytes:Buffer.byteLength(JSON.stringify(r)),returned:r.results.length})));return mutate?mutate(rs):rs;}};
  const options={binding,namespace:'subtitle-catalog-fixture',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3};const native=fn=>r.withNativeWebStorage(options,fn),source=async fn=>{f.pg=db;try{return await fn();}finally{f.pg=null;}};
  const resetMeter=()=>{calls=reads=writes=bytes=0;charges=[];f.pgCalls=0;mutate=null;};
  const put=async(name,rows)=>{const table=catalog.tables.find(t=>t.name===name);for(const row of rows){const keys=Object.keys(row);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const c=table.columns.find(c=>c.name===k),v=row[k];return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;})).run();}};
  const compare=async(name,args=[])=>{const expected=await source(()=>r.original[name](...args));resetMeter();const actual=await native(()=>r.current[name](...args));assert.deepEqual(actual,expected);assert.equal(f.pgCalls,0);assert.equal(writes,0);return actual;};
  await put('channel',Array.from({length:5},(_,i)=>({id:id(i+1),slug:'member-'+i,display_name:'成员 '+i,primary_platform:'youtube',country:i%2?'EN':'JP',is_active:i!==3,review_status:i===4?'pending':'approved'})));
  await put('stream',Array.from({length:72},(_,i)=>({id:id(200+i),channel_id:id(i<60?i%3+1:i%5+1),platform:i===62||i===63?'twitch':'youtube',platform_video_id:i===62?'schedule:pending':'video-'+i,title:'配信😀'.repeat(70),status:i===64?'live':'ended',is_hidden:i===65,has_archive:i!==66,is_members_only:i===67,actual_start_at:i===68?null:'2026-09-28T'+String(i%24).padStart(2,'0')+':00:00.000001Z',actual_end_at:i===69?null:'2026-09-29T'+String(i%24).padStart(2,'0')+':30:00.000002Z',topic_slug:i%4===0?'freechat':i%4===1?'chat':null})));
  await put('stream_classification',Array.from({length:72},(_,i)=>({stream_id:id(200+i),stream_type:i%4===1?'gaming':i%4===2?'chat':null,confidence:.9,model:'fixture',raw_json:{},game_canonical:i%2?'GameΣ':null})).filter(row=>row.stream_type!==null));
  await put('subtitle_track',Array.from({length:40},(_,i)=>({platform:'youtube',platform_video_id:'video-'+i,target_lang:i===0?'en':'zh-Hant',source_lang:'ja',model:'fixture',cues:[{s:0,e:1000,ja:'本文',zh:'字幕'}],revision:id(500+i),updated_at:i===1?'2026-09-22T00:00:00.000000Z':'2026-09-29T'+String(i%24).padStart(2,'0')+':00:00.000000Z'})));
  await put('subtitle_track',[{platform:'youtube',platform_video_id:'video-2',target_lang:'en',source_lang:'ja',model:'fixture',cues:[],revision:id(900),updated_at:now}]);
  await put('subtitle_job_status',Array.from({length:35},(_,i)=>({platform:i===27||i===28?'twitch':'youtube',platform_video_id:i===27?'schedule:pending':'video-'+(i+35),stage:i%3===0?'queued':'translating',pct:i%3===0?null:i,updated_at:i===33?'2026-09-28T00:00:00.000000Z':i%2?'2026-09-29T23:30:00.000000Z':'2026-09-29T23:15:00.000000Z'})));
  await t.test('stats, facets, all filters and24-card paging match exact source/cache contracts',async()=>{
   await compare('getSubtitleStats');await compare('getSubtitleFacets');
   for(const params of [{},{sort:'old',page:'2'},{sort:'long',page:'500'},{game:'GameΣ'},{member:'member-1'},{branch:'EN'},{from:'2026-09-29',to:'2026-09-29'},{dur:'long'},{flag:'sub'},{game:'missing'}])for(const type of ['all','chat','other'])await compare('getSubtitleArchive',[r.parseArchiveFilters(params),type]);
   const cache=f.caches.filter(x=>x.key[0].startsWith('subtitle-catalog'));assert.deepEqual(cache.slice(0,3),cache.slice(3));assert.deepEqual(cache.slice(0,3).map(x=>x.options),[{revalidate:1800},{revalidate:1800},{revalidate:300}]);
  });
  await t.test('D1-only members-only flag removes a tracked archive from the list, its total, stats and facets',async()=>{
   // Row i===67 is members-only in both stores but has no track, so it was never listed. video-5 has a track and is an
   // "other" (gaming) archive published 2026-09-29T05:00, inside the 7-day window. The flag is set in D1 only and restored.
   const snapshot=async()=>{const all=r.parseArchiveFilters({}),first=await native(()=>r.current.getSubtitleArchive(all,'all')),rows=[...first.rows];for(let page=2;page<=Math.ceil(first.total/24);page++)rows.push(...(await native(()=>r.current.getSubtitleArchive(r.parseArchiveFilters({page:String(page)}),'all'))).rows);
    return {total:first.total,other:(await native(()=>r.current.getSubtitleArchive(all,'other'))).total,rows,stats:await native(()=>r.current.getSubtitleStats()),facets:await native(()=>r.current.getSubtitleFacets())};};
   const set=v=>d1.prepare("UPDATE public__stream SET is_members_only=? WHERE platform='youtube' AND platform_video_id='video-5'").bind(v).run();
   const before=await snapshot();assert.equal(before.rows.length,before.total);assert.ok(before.rows.some(c=>c.platformVideoId==='video-5'));
   await set(1);
   try{
    const after=await snapshot();
    assert.equal(after.total,before.total-1);assert.equal(after.other,before.other-1);assert.equal(after.rows.length,after.total);
    assert.equal(after.rows.some(c=>c.platformVideoId==='video-5'),false);assert.deepEqual(after.rows.map(c=>c.platformVideoId),before.rows.map(c=>c.platformVideoId).filter(v=>v!=='video-5'));
    for(const c of after.rows){assert.equal(Object.hasOwn(c,'av'),false);assert.equal(Object.hasOwn(c,'isMembersOnly'),false);}
    assert.deepEqual({...after.stats,hours:undefined},{...before.stats,hours:undefined,recent:before.stats.recent-1,other:before.stats.other-1});
    assert.equal(after.facets.total,before.facets.total-1);assert.equal(after.facets.flags.sub,before.facets.flags.sub-1);
    assert.equal(after.facets.members.reduce((n,m)=>n+m.count,0),after.facets.total);
   }finally{await set(0);}
   assert.deepEqual(await snapshot(),before);assert.equal(f.pgCalls,0);
  });
  await t.test('queue truncation/total/priority, scalar180-char title and actual single-cache API match',async()=>{
   const result=await compare('getSubtitleQueue');assert.equal(result.items.length,12);assert.ok(result.total>12);assert.equal([...result.items[0].title].length,180);assert.equal(calls,1);
   const expected=await source(()=>r.originalQueue.GET());resetMeter();const actual=await native(()=>r.queue.GET());assert.deepEqual(await actual.json(),await expected.json());assert.equal(actual.headers.get('cache-control'),expected.headers.get('cache-control'));assert.ok(actual.headers.get('cache-control').includes('s-maxage=60'));assert.equal(calls,1);
  });
  await t.test('D1-only waiting stage: solo streams follow the talk queue and keep the idle cache',async()=>{
   // The frozen source has no 'waiting' stage, so this runs on D1 alone and restores the shared rows.
   const saved=(await d1.prepare('SELECT platform,platform_video_id,stage,pct,updated_at FROM public__subtitle_job_status').all()).results;
   const job=(video,stage)=>d1.prepare('INSERT INTO public__subtitle_job_status(platform,platform_video_id,stage,pct,updated_at)VALUES(?,?,?,?,?)').bind('youtube',video,stage,stage==='asr'?50:null,'2026-09-29T23:30:00.000000Z');
   await d1.prepare('DELETE FROM public__subtitle_job_status').run();
   try{
    await d1.batch([job('video-40','waiting'),job('video-41','queued'),job('video-42','asr'),job('video-43','waiting')]);
    resetMeter();const queue=await native(()=>r.current.getSubtitleQueue());
    assert.deepEqual(queue.items.map(i=>i.stage),['asr','queued','waiting','waiting'],'running, then the talk queue, then the solo lane');
    assert.deepEqual(queue.items.filter(i=>i.stage==='waiting').map(i=>i.videoId).sort(),['video-40','video-43']);
    assert.equal(queue.total,4);assert.equal(calls,1);
    const busy=await native(()=>r.queue.GET());assert.ok(busy.headers.get('cache-control').includes('s-maxage=60'));
    await d1.prepare("DELETE FROM public__subtitle_job_status WHERE stage<>'waiting'").run();
    const idle=await native(()=>r.queue.GET());
    assert.deepEqual((await idle.json()).items.map(i=>i.stage),['waiting','waiting']);
    assert.ok(idle.headers.get('cache-control').includes('s-maxage=300'),'only solo streams waiting: the idle cadence');
   }finally{
    await d1.prepare('DELETE FROM public__subtitle_job_status').run();
    for(const row of saved)await d1.prepare('INSERT INTO public__subtitle_job_status(platform,platform_video_id,stage,pct,updated_at)VALUES(?,?,?,?,?)').bind(row.platform,row.platform_video_id,row.stage,row.pct,row.updated_at).run();
   }
   assert.equal(f.pgCalls,0);
  });
  await t.test('30K stream metadata and large cue arrays retain parity without cue transfer',async()=>{
   await pg.query("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,actual_end_at,has_archive)SELECT ('ee000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'youtube','bulk-'||n,'Stream '||n,'ended','2026-09-28T10:00:00Z','2026-09-28T12:00:00Z',true FROM generate_series(1,30000)n",[id(1)]);
   await d1.prepare("WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<30000)INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,actual_end_at,has_archive)SELECT 'ee000000-0000-4000-8000-'||printf('%012d',n),?,'youtube','bulk-'||n,'Stream '||n,'ended','2026-09-28T10:00:00.000000Z','2026-09-28T12:00:00.000000Z',1 FROM ns").bind(id(1)).run();
   await pg.exec("INSERT INTO subtitle_track(platform,platform_video_id,source_lang,target_lang,model,cues,updated_at) SELECT 'youtube','bulk-'||n,'ja','zh-Hant','fixture','[]'::jsonb,'2026-09-29T10:00:00Z' FROM generate_series(1,30000)n");
   await d1.prepare("WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<30000)INSERT INTO public__subtitle_track(platform,platform_video_id,source_lang,target_lang,model,cues,updated_at)SELECT 'youtube','bulk-'||n,'ja','zh-Hant','fixture','[]','2026-09-29T10:00:00.000000Z' FROM ns").run();
   const payload=JSON.stringify([{s:0,e:1000,ja:'x'.repeat(400000),zh:'字幕'}]);await pg.query("UPDATE subtitle_track SET cues=$1::jsonb WHERE platform_video_id='video-1'",[payload]);await d1.prepare("UPDATE public__subtitle_track SET cues=? WHERE platform_video_id='video-1'").bind(payload).run();
   for(const [name,args]of [['getSubtitleStats',[]],['getSubtitleFacets',[]],['getSubtitleArchive',[r.parseArchiveFilters({}),'all']],['getSubtitleQueue',[]]]){const at=performance.now();await compare(name,args);assert.ok(bytes<131072);assert.ok(reads<1000000);if(name==='getSubtitleQueue')assert.ok(reads<500,'queue scanned '+reads+' rows');t.diagnostic(JSON.stringify({case:name+'30000',calls,reads,writes,bytes,charges,totalOracleAndNativeMs:performance.now()-at}));}
  });
  await t.test('default PostgreSQL, error receipts and cancellation never retry/fallback; queue failures503',async()=>{
   assert.deepEqual(await source(()=>r.current.getSubtitleStats()),await source(()=>r.original.getSubtitleStats()));
   for(const corrupt of [()=>{throw Error('unknown outcome')},rs=>[{...rs[0],success:false}],rs=>[{...rs[0],meta:{...rs[0].meta,rows_read:null}}],rs=>[{...rs[0],meta:{...rs[0].meta,rows_written:1}}]]){resetMeter();mutate=corrupt;await assert.rejects(native(()=>r.current.getSubtitleStats()));assert.equal(calls,1);assert.equal(f.pgCalls,0);}
   resetMeter();mutate=()=>{throw Error('queue unavailable')};const response=await native(()=>r.queue.GET());assert.equal(response.status,503);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(calls,1);
   resetMeter();await assert.rejects(native(()=>r.withQueryAbort(AbortSignal.abort(),()=>r.current.getSubtitleStats())));assert.equal(calls,0);
   await pg.exec('TRUNCATE subtitle_job_status');await d1.prepare('DELETE FROM public__subtitle_job_status').run();const expected=await source(()=>r.originalQueue.GET());const empty=await native(()=>r.queue.GET());assert.deepEqual(await empty.json(),await expected.json());assert.ok(empty.headers.get('cache-control').includes('s-maxage=300'));
  });
 }finally{globalThis.fetch=savedFetch;delete globalThis.__subtitleCatalog;await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
