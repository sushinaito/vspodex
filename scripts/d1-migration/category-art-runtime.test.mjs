import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { buildSchema } from './schema.mjs';
import { INGEST_CLOCK_SQL } from './ingest-schema.mjs';
import { YOUTUBE_CLOCK_MS } from './youtube-admission-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('./fixtures/category-art-source.ts',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'),'173cea7f93cd803f3f3f6adaec928c253b0451563a497dee780f6c9a1e143e17');
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),DAY=86400000;
const stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const q=v=>'"'+v.replaceAll('"','""')+'"';
const art=(name,n=1,url='https://static-cdn.jtvnw.net/ttv-boxart/game-{width}x{height}.jpg')=>({id:String(n),name,box_art_url:url});
const ordered=rows=>[...rows].sort((a,b)=>Buffer.compare(Buffer.from(a.key),Buffer.from(b.key)));

test('actual category-art job preserves PostgreSQL semantics and bounded Twitch work on D1',async t=>{
 const f=globalThis.__categoryArt={now:NOW,pgCalls:0,allowPg:false,logs:[],requests:[],sleeps:[],client:'fixture',secret:'fixture',limit:'400',fetch:null,candidates:null};
 const dir=mkdtempSync(tmpdir()+'/d1-category-art-');let mf,pg;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {runRefreshCategoryArt} from './apps/worker/src/cli/refresh-category-art.ts';",
   "export {createD1CategoryArtStore} from './apps/worker/src/lib/d1-category-art.ts';",
   "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';",
   "export {runRefreshCategoryArt as sourceRun} from 'source-category';",
   "import {PgDialect} from 'drizzle-orm/pg-core';export const dialect=new PgDialect();",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
   define:{'process.env.TWITCH_CLIENT_ID':'globalThis.__categoryArt.client','process.env.TWITCH_CLIENT_SECRET':'globalThis.__categoryArt.secret','process.env.CATEGORY_ART_MAX_PER_RUN':'globalThis.__categoryArt.limit'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__categoryArt.now]));}static now(){return globalThis.__categoryArt.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const fetch=(...a)=>globalThis.__categoryArt.fetch(...a);"},
   plugins:[{name:'offline-category',setup(b){
    b.onResolve({filter:/^source-category$/},()=>({path:'source',namespace:'oracle'}));
    b.onLoad({filter:/.*/,namespace:'oracle'},()=>({contents:source,loader:'ts',resolveDir:root+'apps/worker/src/cli'}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?(?:db|log)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__categoryArt;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return {execute:q=>f.pgExecute(q)};}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__categoryArt.logs.push({k,a})]));export async function sleep(ms,signal){globalThis.__categoryArt.sleeps.push(ms);signal?.throwIfAborted();}"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'category-art',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'category-art-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'").replaceAll(YOUTUBE_CLOCK_MS,String(NOW))).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['channel','stream','stream_classification','category_art'];
  for(const name of names){
   const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+stamp(NOW)+"'::timestamptz"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');
   for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);
  }
  f.pgExecute=async query=>{const v=r.dialect.sqlToQuery(query);const rows=(await pg.query(v.sql.replaceAll('now()',"'"+stamp(f.now)+"'::timestamptz"),v.params)).rows;if(v.sql.includes('mode() WITHIN GROUP'))f.candidates=rows;return rows;};
  let calls=0,bytes=0,reads=0,writes=0,after=null,before=null,transform=null,http=null;
  const wrap=(s,sql)=>({bind:(...v)=>{assert.ok(v.length<=100);return wrap(s.bind(...v),sql);},all:async()=>{
   calls++;await before?.(sql);const out=await s.all();bytes+=Buffer.byteLength(JSON.stringify(out));reads+=out.meta.rows_read;writes+=out.meta.rows_written;await after?.(sql);return transform?transform(out,sql):out;
  }});
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now)+"'")),sql)};
  const store=r.createD1CategoryArtStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id});
  const signal=()=>new AbortController().signal;
  const insert=async(table,values)=>{
   const keys=Object.keys(values),definition=catalog.tables.find(t=>t.name===table&&t.schema==='public');
   const native=Object.entries(values).map(([key,v])=>{const type=definition.columns.find(c=>c.name===key).type;return typeof v==='boolean'?Number(v):v!==null&&(type==='jsonb'||type.endsWith('[]'))?JSON.stringify(v):v;});
   await d1.prepare('INSERT INTO public__'+table+'('+keys.join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').bind(...native).run();
   await pg.query('INSERT INTO '+table+'('+keys.join(',')+') VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.entries(values).map(([key,v])=>definition.columns.find(c=>c.name===key).type==='jsonb'?JSON.stringify(v):v));
  };
  let serial=10;
  const game=async(label,hidden=false)=>{const n=serial++;await insert('stream',{id:id(n),channel_id:id(1),platform:'youtube',platform_video_id:'v'+String(n).padStart(10,'0'),title:'fixture',status:'ended',is_hidden:hidden});await insert('stream_classification',{stream_id:id(n),stream_type:'gameplay',game_canonical:label,confidence:0.8,model:'fixture',raw_json:{}});};
  const existing=async(key,extra={})=>insert('category_art',{game_key:key,twitch_game_id:'9',matched_name:key,box_art_url:'old-{width}x{height}.jpg',source:'twitch-exact',checked_at:stamp(NOW-DAY),...extra});
  const rows=async()=> (await d1.prepare('SELECT * FROM public__category_art ORDER BY game_key').all()).results;
  const pgRows=async()=> (await pg.query("SELECT game_key,twitch_game_id,matched_name,box_art_url,source,to_char(checked_at,'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') checked_at FROM category_art ORDER BY game_key")).rows;
  const oracle=async()=>{f.allowPg=true;try{await r.sourceRun({signal:signal()});return f.candidates;}finally{f.allowPg=false;}};
  const reset=async()=>{
   for(const name of ['category_art','stream_classification','stream','channel']){await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('DELETE FROM '+name);}
   await insert('channel',{id:id(1),slug:'talent',display_name:'Talent',primary_platform:'youtube',review_status:'approved'});
   serial=10;f.now=NOW;f.pgCalls=0;f.allowPg=false;f.logs=[];f.requests=[];f.sleeps=[];f.client='fixture';f.secret='fixture';f.limit='400';f.candidates=null;
   calls=bytes=reads=writes=0;before=after=transform=http=null;
   f.fetch=async(url,options={})=>{options.signal?.throwIfAborted();const u=new URL(url);f.requests.push(u);const custom=await http?.(u,options);if(custom)return custom;
    if(u.hostname==='id.twitch.tv')return Response.json({access_token:'fixture-token',expires_in:3600,token_type:'bearer'});
    assert.equal(u.hostname,'api.twitch.tv');
    if(u.pathname==='/helix/games')return Response.json({data:u.searchParams.getAll('name').map(name=>art(name))});
    if(u.pathname==='/helix/search/categories')return Response.json({data:[]});
    throw Error('Unexpected offline provider URL '+u.pathname);
   };
  };
  await t.test('constructor and aborted/missing-credential startup are inert; incomplete store never falls back',async()=>{
   await reset();assert.equal(store.storage,'d1');assert.equal(calls,0);
   assert.throws(()=>r.createD1CategoryArtStore(binding,{textProfile:'bad'}),/profile/);
   assert.throws(()=>r.createD1CategoryArtStore({}, {textProfile:r.POSTGRES_TEXT_PROFILE.id}),/binding/i);
   await r.runRefreshCategoryArt({signal:AbortSignal.abort(),store});
   f.client='';await r.runRefreshCategoryArt({signal:signal(),store});f.client='fixture';
   await assert.rejects(r.runRefreshCategoryArt({signal:signal(),store:{storage:'d1'}}),/store|native/i);
   assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('Unicode lower, ASCII-space trim, label modes, ties and visibility match the original PostgreSQL query',async()=>{
   await reset();
   for(const [label,n] of [[' APEX ',3],['Apex',2],['apex',1],['İ',2],['i',1],['ΟΣ',1],['οσ',1],['ος',1],['ＡＢＣ',1],['漢字ゲーム',2],['\tGame\t',1],[' Game ',1],['\u00a0Game\u00a0',1],['    ',1],['',1],[null,1]])for(let i=0;i<n;i++)await game(label);
   await game('Hidden only',true);const native=await store.candidates(400,30,signal());const sourceRows=await oracle();
   assert.deepEqual(ordered(native),ordered(sourceRows));assert.equal(native.find(v=>v.key==='apex').label,'APEX');assert.equal(native.find(v=>v.key==='οσ').label,'ΟΣ');assert.ok(native.some(v=>v.key==='\tgame\t'));
   await r.runRefreshCategoryArt({signal:signal(),store});assert.deepEqual(await rows(),await pgRows());
  });
  await t.test('strict 30-day miss cutoff, successful cache and matched-but-artless retry match source',async()=>{
   await reset();
   for(const name of ['Old miss','Boundary miss','Fresh miss','Success','Missing art'])await game(name);
   await existing('old miss',{source:'none',checked_at:stamp(NOW-30*DAY-1),box_art_url:null});
   await existing('boundary miss',{source:'none',checked_at:stamp(NOW-30*DAY),box_art_url:null});
   await existing('fresh miss',{source:'none',box_art_url:null});
   await existing('success');await existing('missing art',{box_art_url:null});
   assert.deepEqual(ordered(await store.candidates(400,30,signal())),ordered(await oracle()));
   const keys=(await store.candidates(400,30,signal())).map(v=>v.key).sort();assert.deepEqual(keys,['missing art','old miss']);
  });
  await t.test('actual exact/search pipeline rejects fuzzy mismatches, stores misses and normalizes art',async()=>{
   await reset();for(const name of ['Exact','Street Fighter 6','Wrong match','Placeholder'])await game(name);
   http=async u=>u.pathname==='/helix/games'?Response.json({data:[art('Exact'),art('Placeholder',2,'https://static-cdn.jtvnw.net/ttv-static/404.jpg')]}):u.pathname==='/helix/search/categories'?Response.json({data:[u.searchParams.get('query')==='Street Fighter 6'?art('Street-Fighter 6',3,'https://static-cdn.jtvnw.net/ttv-boxart/3-52x72.jpg'):art('Wrong match 2',4)]}):null;
   await r.runRefreshCategoryArt({signal:signal(),store});await oracle();assert.deepEqual(await rows(),await pgRows());
   const records=await rows();assert.equal(records.find(v=>v.game_key==='wrong match').source,'none');assert.equal(records.find(v=>v.game_key==='placeholder').box_art_url,null);assert.match(records.find(v=>v.game_key==='street fighter 6').box_art_url,/\{width\}x\{height\}/);
   assert.ok(f.sleeps.every(n=>n===100));assert.equal(calls,2);
  });
  await t.test('rate limiting retains completed results and defers the remainder without retry',async()=>{
   await reset();for(const name of ['First','Second','Third'])await game(name);
   http=async u=>u.pathname==='/helix/games'?Response.json({data:[art('First')]}):u.pathname==='/helix/search/categories'?new Response('limited',{status:429}):null;
   await r.runRefreshCategoryArt({signal:signal(),store});
   assert.equal((await rows()).length,1);assert.equal((await rows())[0].game_key,'first');assert.equal(calls,2);assert.equal(f.requests.filter(u=>u.pathname==='/helix/search/categories').length,1);
  });
  await t.test('fatal provider error and cancellation after resolution do not write partial results',async()=>{
   for(const abort of [false,true]){
    await reset();await game('First');await game('Second');const controller=new AbortController();
    http=async u=>{if(u.pathname==='/helix/games'){if(abort)controller.abort();return Response.json({data:[art('First')]});}if(u.pathname==='/helix/search/categories')return new Response('failure',{status:500});};
    if(abort)await r.runRefreshCategoryArt({signal:controller.signal,store});else await assert.rejects(r.runRefreshCategoryArt({signal:controller.signal,store}),/500/);
    assert.equal((await rows()).length,0);assert.equal(calls,1);
   }
  });
  await t.test('empty candidates avoid provider calls and writes; default caller still selects PostgreSQL',async()=>{
   await reset();await r.runRefreshCategoryArt({signal:signal(),store});assert.equal(calls,1);assert.equal(f.requests.length,0);assert.equal(f.pgCalls,0);
   f.allowPg=true;await r.runRefreshCategoryArt({signal:signal()});f.allowPg=false;assert.equal(f.pgCalls,1);assert.equal(calls,1);
  });
  await t.test('candidate profile/byte/malformed receipt failures occur before provider dispatch',async()=>{
   for(const kind of ['bytes','rows','success']){
    await reset();await game('one');
    transform=out=>kind==='success'?{...out,success:false}:kind==='rows'?{...out,results:[]}:{...out,results:[{...out.results[0],bytes:999999,wire:null}]};
    await assert.rejects(r.runRefreshCategoryArt({signal:signal(),store}),/bound|receipt|acknowledg/i);
    assert.equal(f.requests.length,0);assert.equal(calls,1);
   }
  });
  await t.test('SQL response gate withholds oversized candidate text rather than exporting it',async()=>{
   await reset();for(let i=0;i<3;i++)await game('X'.repeat(60000)+i);
   await assert.rejects(store.candidates(400,30,signal()),/bound/i);assert.equal(calls,1);assert.ok(bytes<2048);assert.equal(f.requests.length,0);
  });
  await t.test('atomic upsert rolls back all rows on a late constraint error and unknown acknowledgements are not retried',async()=>{
   await reset();await existing('first');
   const old=await rows(),batch=['first','second'].map(key=>({key,twitchGameId:'1',matchedName:key,boxArtUrl:null,source:'none'}));
   await d1.prepare("CREATE TRIGGER fail_art BEFORE INSERT ON public__category_art WHEN NEW.game_key='second' BEGIN SELECT RAISE(ABORT,'fixture art failure');END").run();
   await assert.rejects(store.write(batch,signal()),/fixture art failure/);assert.deepEqual(await rows(),old);
   await d1.prepare('DROP TRIGGER fail_art').run();after=async()=>{throw Error('lost category acknowledgement');};
   await assert.rejects(store.write(batch,signal()),/lost category acknowledgement/);assert.equal(calls,2);assert.equal((await rows()).length,2);
  });
  await t.test('malformed/oversized write inputs and canceled operations dispatch no SQL',async()=>{
   await reset();
   await assert.rejects(store.candidates(401,30,signal()),/bound|limit/i);
   await assert.rejects(store.candidates(0,30,signal()),/bound|limit/i);
   await assert.rejects(store.candidates(400,30,AbortSignal.abort()));
   const row={key:'one',twitchGameId:null,matchedName:null,boxArtUrl:null,source:'none'};
   for(const values of [[row,row],[{...row,source:'invalid'}],[{...row,key:'bad\u0000'}],[{...row,matchedName:'x'.repeat(600000)}]])await assert.rejects(store.write(values,signal()));
   await assert.rejects(store.write([row],AbortSignal.abort()));assert.equal(calls,0);
  });
  await t.test('an explicitly budgeted larger limit retains configured selection without changing defaults',async()=>{
   await reset();const larger=r.createD1CategoryArtStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,maxCandidates:500});await game('one');
   assert.equal((await larger.candidates(500,30,signal())).length,1);assert.equal(calls,1);
  });
  await t.test('400-name run keeps four exact batches, 400 spaced searches and one atomic database write',async()=>{
   await reset();
   // Bulk fixture seed avoids measuring the setup as application work.
   await d1.prepare("WITH RECURSIVE n(i)AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<401) INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status) SELECT '00000000-0000-4000-8000-'||printf('%012d',1000+i),?,'youtube','bulk'||i,'fixture','ended' FROM n").bind(id(1)).run();
   await d1.prepare("INSERT INTO public__stream_classification(stream_id,stream_type,game_canonical,confidence,model,raw_json) SELECT id,'gameplay','Game '||substr(id,25),0.8,'fixture','{}' FROM public__stream").run();
   http=async u=>u.hostname==='api.twitch.tv'?Response.json({data:[]}):null;
   await r.runRefreshCategoryArt({signal:signal(),store});
   const exact=f.requests.filter(u=>u.pathname==='/helix/games'),search=f.requests.filter(u=>u.pathname==='/helix/search/categories');
   assert.equal(exact.length,4);assert.ok(exact.every(u=>u.searchParams.getAll('name').length===100));assert.equal(search.length,400);assert.equal(f.sleeps.length,400);
   assert.equal((await rows()).length,400);assert.equal(calls,2);assert.equal(f.pgCalls,0);assert.ok(writes<=800);assert.ok(reads<50000);assert.ok(bytes<131072);
   t.diagnostic(JSON.stringify({case:'400-category-run',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,exactRequests:exact.length,searchRequests:search.length}));
  });
 }finally{await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});delete globalThis.__categoryArt;}
});
