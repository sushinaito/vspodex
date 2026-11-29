import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const hashes={'web-stream-collab-source.ts':'c23d740fa3868ed073d1ab4952faa7d5d95cd59a2189d9b98fc13f4801599ac4','web-stream-live-route-source.ts':'c87a7316e758969ff7c07dab649de681e988ab3f6a26dc5239518019c954e4fd'};
for(const [file,hash]of Object.entries(hashes))assert.equal(createHash('sha256').update(readFileSync(root+'scripts/d1-migration/fixtures/'+file)).digest('hex'),hash);
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite'),id=n=>'bc000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
test('actual collaborator lookup and live API preserve PostgreSQL source on local workerd',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-stream-core-'),savedFetch=globalThis.fetch;let pg,mf,calls=0,reads=0,writes=0,bytes=0,mutate;
 const f={pg:null,pgCalls:0,caches:[]};globalThis.__streamCore=f;
 try{
  globalThis.fetch=async()=>{throw Error('Unadmitted provider request')};
  const bundled=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export * as current from './apps/web/lib/streams/collab.ts';export * as live from './apps/web/app/api/streams/live/route.ts';export * as original from 'source:collab';export * as originalLive from 'source:live';export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';export {withQueryAbort} from './packages/db/src/query-abort.ts';`},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^source:/},a=>({path:a.path.slice(7),namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/'+(a.path==='collab'?'web-stream-collab-source.ts':'web-stream-live-route-source.ts'),'utf8'),loader:'ts',resolveDir:root+(a.path==='collab'?'apps/web/lib/streams':'apps/web/app/api/streams/live')}));
   const aliases={'@tsukimi/db':'db','@/lib/cached-query':'cache','next/server':'next',postgres:'pg'};
   b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({db:`export * from './packages/db/src/index.ts';export function getDb(){const f=globalThis.__streamCore;f.pgCalls++;if(!f.pg)throw Error('Forbidden PostgreSQL fallback');return f.pg}`,cache:'export function cachedQuery(fn,key,options){globalThis.__streamCore.caches.push({key,options});return fn}',next:'export const NextResponse={json:(body,init)=>Response.json(body,init)}',pg:'export default function(){throw Error("Forbidden PostgreSQL connection")}'})[a.path]}));
  }}]});writeFileSync(dir+'/runtime.mjs',bundled.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  pg=new PGlite();for(const en of catalog.enums)await pg.exec('CREATE TYPE '+q(en.name)+' AS ENUM('+en.labels.map(x=>"'"+x+"'").join(',')+')');
  for(const name of ['channel','channel_platform_link','stream']){const table=catalog.tables.find(t=>t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');}
  const db=drizzle(pg),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'stream-core',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'core-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
  const binding={prepare:sql=>d1.prepare(sql),batch:async ss=>{calls++;const rows=await d1.batch(ss);for(const row of rows){reads+=row.meta.rows_read;writes+=row.meta.rows_written;}bytes+=Buffer.byteLength(JSON.stringify(rows));return mutate?mutate(rows):rows;}};
  const options={binding,namespace:'stream-core-fixture',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:10000};
  const native=fn=>r.withNativeWebStorage(options,fn),source=async fn=>{f.pg=db;try{return await fn();}finally{f.pg=null;}};
  const resetMeter=()=>{calls=reads=writes=bytes=0;f.pgCalls=0;mutate=null;};
  const put=async(name,rows)=>{const table=catalog.tables.find(t=>t.name===name);for(const row of rows){const keys=Object.keys(row);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const c=table.columns.find(c=>c.name===k),v=row[k];return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;})).run();}};
  await put('channel',Array.from({length:100},(_,i)=>({id:id(i+1),slug:i===0?'tsuna':i===1?'abc':'member-'+i,display_name:i===1?'Abc':'メンバー'+i,primary_platform:'youtube',is_active:i!==98,review_status:i===99?'pending':'approved',aliases:i===0?['つな',' TUNA ','ab','みみみ','ema']:[' エイリアス ',' abc ','foo']})));
  await put('channel_platform_link',Array.from({length:100},(_,i)=>({id:id(1000+i),channel_id:id(i+1),platform:'youtube',platform_channel_id:'UC'+i,platform_handle:i%2?'handle'+i:null})));
  await put('channel_platform_link',[{id:id(1100),channel_id:id(1),platform:'twitch',platform_channel_id:'123',platform_handle:'tsuna'}]);
  const streamRows=Array.from({length:120},(_,i)=>({id:id(2000+i),channel_id:id(i%100+1),platform:i===0?'twitch':'youtube',platform_video_id:'video-'+i,title:'タイトル '+i,status:i===117?'scheduled':'live',is_hidden:i===116,has_archive:true,actual_start_at:'2026-09-29T'+String(1+Math.floor(i/60)).padStart(2,'0')+':'+String(i%60).padStart(2,'0')+':00.000000Z',concurrent_viewers:i===0?null:200-i}));
  await put('stream',streamRows);await put('stream',[{id:id(3000),channel_id:id(1),platform:'twitch',platform_video_id:'schedule:hidden',title:'excluded',status:'live',concurrent_viewers:9999}]);
  await t.test('lookup exact tokens, visibility, arrays and cache contract match frozen source',async()=>{
   const expected=await source(()=>r.original.loadCollabLookup());resetMeter();const actual=await native(()=>r.current.loadCollabLookup());assert.deepEqual(actual,expected);assert.equal(actual.channels.length,98);assert.equal(calls,1);assert.equal(writes,0);assert.equal(f.pgCalls,0);assert.ok(reads<1000);assert.ok(bytes<65536);assert.deepEqual(f.caches[0],f.caches[1]);t.diagnostic(JSON.stringify({case:'lookup100channels',calls,reads,writes,bytes}));
  });
  await t.test('actual route preserves24 cap, exact DTO/order/slot and CDN headers',async()=>{
   const expected=await source(()=>r.originalLive.GET());const expectedBody=await expected.json();resetMeter();const actual=await native(()=>r.live.GET());assert.deepEqual(await actual.json(),expectedBody);assert.equal(expectedBody.items.length,24);assert.equal(expectedBody.items[0].concurrentViewers,null);assert.equal(expectedBody.items[0].channel.platformHandle,'tsuna');assert.equal(actual.headers.get('cache-control'),expected.headers.get('cache-control'));assert.equal(calls,1);assert.equal(f.pgCalls,0);assert.equal(writes,0);assert.ok(reads<1000);assert.ok(bytes<32768);t.diagnostic(JSON.stringify({case:'live120rows',calls,reads,writes,bytes}));
  });
  await t.test('default PostgreSQL and namespace ownership remain explicit',async()=>{
   assert.deepEqual(await source(()=>r.current.loadCollabLookup()),await source(()=>r.original.loadCollabLookup()));assert.deepEqual(await source(async()=>(await r.live.GET()).json()),await source(async()=>(await r.originalLive.GET()).json()));
   resetMeter();await native(()=>r.current.loadCollabLookup());await r.withNativeWebStorage({...options,namespace:'other'},()=>r.live.GET());assert.equal(calls,2);assert.equal(f.pgCalls,0);
  });
  await t.test('lost/failed/writing/invalid/oversized receipts and abort never retry or fall back',async()=>{
   for(const corrupt of [()=>{throw Error('unknown outcome')},rows=>[{...rows[0],success:false}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_read:null}}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_written:1}}],rows=>[{...rows[0],results:[{pad:'x'.repeat(2100000)}]}]]){for(const operation of [()=>r.current.loadCollabLookup(),()=>r.live.GET()]){resetMeter();mutate=corrupt;await assert.rejects(native(operation));assert.equal(calls,1);assert.equal(f.pgCalls,0);}}
   resetMeter();const controller=new AbortController();controller.abort();await assert.rejects(native(()=>r.withQueryAbort(controller.signal,()=>r.live.GET())));assert.equal(calls,0);assert.equal(f.pgCalls,0);
  });
 }finally{globalThis.fetch=savedFetch;delete globalThis.__streamCore;await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
