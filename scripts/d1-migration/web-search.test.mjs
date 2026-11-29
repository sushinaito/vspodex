import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createContract,createExportQuery,prepareChunk,receiptSchema,beginImport,applyChunk} from './transfer.mjs';
import {buildSchema} from './schema.mjs';
import {prepareApplicationSearchVerification,applicationSearchTotalsSql} from './search-verification.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url))),q=s=>'"'+s.replaceAll('"','""')+'"',id=n=>'ca000000-0000-4000-8000-'+String(n).padStart(12,'0');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
test('actual web search and command palette preserve frozen PostgreSQL semantics in trusted native scope',{timeout:120000},async t=>{
 const dir=mkdtempSync(tmpdir()+'/web-search-');let pg,mf;const f=globalThis.__search={pg:null,calls:0,allowed:true};
 try{
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export * as current from './apps/web/lib/search/queries.ts';export * as original from 'source:queries';export * as palette from './apps/web/app/api/command-palette/search/route.ts';export * as originalPalette from 'source:palette';export {withNativeWebStorage,getNativeWebStore,nativeWebUsage} from './apps/web/lib/db/native-web-context.ts';export {createD1SearchStore} from './apps/web/lib/search/d1-store.ts';export {isSearchBusyError} from './apps/web/lib/search/budget-error.ts';export * as suggest from './apps/web/app/api/search/route.ts';export {POSTGRES_TEXT_PROFILE} from '@tsukimi/db/d1';export {NextRequest} from 'next/server';`},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'apps/web/node_modules'],tsconfig:root+'apps/web/tsconfig.json',banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const __dirname=new URL('.',import.meta.url).pathname;"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^source:/},a=>({path:a.path.slice(7),namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/web-search-'+(a.path==='palette'?'palette':'queries')+'-source.ts','utf8').replace("from '@/lib/search/queries'","from 'source:queries'"),resolveDir:root+'apps/web/lib/search',loader:'ts'}));
   const aliases={'@tsukimi/db':'db',postgres:'pg','@/lib/music/catalog-queries':'songs','@/lib/security/rate-limit':'rate'};b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'fixture'}:null);b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root,contents:({db:`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';export function getDb(){assertPostgresStorageAllowed();globalThis.__search.calls++;if(!globalThis.__search.pg)throw Error('PostgreSQL fallback forbidden');return globalThis.__search.pg}`,pg:'export default function(){throw Error("Hosted access forbidden")}',songs:'export async function listSongIndex(){return []}',rate:'export function clientIp(){return "test"}export function consume(){return {allowed:globalThis.__search.allowed,retryAfterSeconds:1}}'}[a.path])}));
  }}]});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {PGlite}=req('@electric-sql/pglite'),{pg_trgm}=req('@electric-sql/pglite/contrib/pg_trgm'),{drizzle}=req('drizzle-orm/pglite');pg=new PGlite({extensions:{pg_trgm}});await pg.exec('CREATE EXTENSION pg_trgm');for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const tables=['channel','stream','stream_classification','clip_channel','clip_video','clip_video_talent'];for(const name of tables){const table=catalog.tables.find(t=>t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)||c.kind==='f'&&tables.includes(c.refTable)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');}
  const sourceDb=drizzle(pg),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-search',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'web-search-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
  let calls=0,reads=0,writes=0,bytes=0,mode=null,lastStatement;const raw=new WeakMap(),meta=new WeakMap(),wrap=(s,sql,params=[])=>{const w={bind:(...v)=>wrap(s.bind(...v),sql,v)};raw.set(w,s);meta.set(w,{sql,params});return w;},binding={prepare:sql=>wrap(d1.prepare(sql),sql),batch:async ss=>{calls++;lastStatement=meta.get(ss.at(-1));const rs=await d1.batch(ss.map(s=>raw.get(s)));for(const r of rs){reads+=r.meta.rows_read;writes+=r.meta.rows_written;}bytes+=Buffer.byteLength(JSON.stringify(rs));if(mode==='metrics')delete rs[0].meta.rows_read;return rs;}};
  const inside=fn=>r.withNativeWebStorage({binding,namespace:'search',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3},fn),source=async fn=>{f.pg=sourceDb;try{return await fn()}finally{f.pg=null}};
  const put=async(name,rows)=>{const table=catalog.tables.find(t=>t.name===name);for(const row of rows){const keys=Object.keys(row);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>Array.isArray(row[k])?'{'+row[k].map(v=>v===null?'NULL':JSON.stringify(v)).join(',')+'}':row[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const c=table.columns.find(c=>c.name===k),v=row[k];return v===null?null:c.type==='timestamp with time zone'?new Date(v).toISOString().replace('Z','000Z'):c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;})).run();}};
  await put('channel',[{id:id(1),slug:'talent-a',display_name:'猫汰つな',aliases:['shibuhal',null,'ハル','abcd'],legacy_team:'LVG',primary_platform:'youtube',review_status:'approved',is_active:true},{id:id(2),slug:'talent-b',display_name:'İSTANBUL ΣΟΣΣ',aliases:['a%b_\\','猫'],legacy_team:'IBG',primary_platform:'youtube',review_status:'approved',is_active:true},{id:id(3),slug:'inactive',display_name:'Hidden Talent',primary_platform:'youtube',review_status:'approved',is_active:false}]);
  await put('stream',Array.from({length:9},(_,n)=>({id:id(100+n),channel_id:id(n===8?3:n%2+1),platform:n===7?'twitch':'youtube',platform_video_id:n===7?'schedule:fixture':'video-'+n,title:['Apex Legends hello','Abcefgx','abcefgxx','日本語 猫 配信','a%b_\\','İstanbul Σοσς','普通の雑談','Apex schedule','Hidden Apex'][n],status:n<2?'live':n<4?'scheduled':'ended',is_hidden:n===6,has_archive:n!==5,concurrent_viewers:n===1?null:100+n,scheduled_start_at:`2099-09-29T12:0${n}:00Z`,actual_start_at:n<2?`2026-09-29T1${n}:00:00Z`:null,actual_end_at:n>=4?`2026-09-29T1${n}:00:00Z`:null,topic_slug:n===3?'freechat':'apex'})));
  await put('stream_classification',Array.from({length:9},(_,n)=>({stream_id:id(100+n),stream_type:n%2?'chat':'gaming',game_canonical:n%3?'Apex Legends':'APEX LEGENDS',confidence:0.9,model:'fixture',raw_json:{}})));
  await put('clip_channel',[{id:id(300),platform_channel_id:'UC-one',display_name:'Apex クリップ',platform_handle:'clip-a',review_status:'approved'},{id:id(301),platform_channel_id:'UC-two',display_name:'Second',review_status:'approved'},{id:id(302),platform_channel_id:'UC-pending',display_name:'Apex pending',review_status:'pending'}]);
  await put('clip_video',Array.from({length:8},(_,n)=>({id:id(400+n),clip_channel_id:id(n===7?302:n%2+300),platform_video_id:'clip-'+n,title:['Apex hello','Abcefgx','abcefgxx','日本語 猫 配信','a%b_\\','İstanbul Σοσς','Hidden Apex','pending'][n],status:n===6?'hidden':'visible',published_at:n===0?null:`2026-09-${20+n}T12:00:00Z`,is_short:n%2===1})));
  await put('clip_video',[{id:id(410),clip_channel_id:id(301),platform_video_id:'extra',title:'unrelated',status:'visible',published_at:'2026-09-01T12:00:00Z'}]);
  await put('clip_video_talent',Array.from({length:8},(_,n)=>({clip_video_id:id(400+n),channel_id:id(n%2+1),is_primary:true})));
  const compare=async(name,args)=>{const p=await source(()=>r.original[name](...args));f.calls=0;const n=await inside(()=>r.current[name](...args));assert.equal(f.calls,0);assert.deepEqual(n,p,name+JSON.stringify(args));return n;};
  await t.test('SQL-maintained index equals independent source tokens and detects corruption',async()=>{
   for(const table of tables.filter(n=>n!=='clip_video_talent')){const entries=(await pg.query('SELECT to_jsonb(t) record FROM '+table+' t')).rows.map(x=>x.record),check=prepareApplicationSearchVerification(table,entries);assert.equal((await d1.prepare(check.sql).bind(...check.params).first()).verified,1,table);}
   const entries=(await pg.query('SELECT to_jsonb(t) record FROM channel t')).rows.map(x=>x.record),plan=prepareApplicationSearchVerification('channel',entries);
   assert.equal((await d1.prepare(plan.sql).bind(...plan.params).first()).verified,1);
   const doc=await d1.prepare('SELECT id,folded FROM app_search_document WHERE kind=1 LIMIT 1').first();
   await d1.prepare("UPDATE app_search_document SET folded='wrong' WHERE id=?").bind(doc.id).run();
   assert.equal((await d1.prepare(plan.sql).bind(...plan.params).first()).verified,0);
   await d1.prepare('UPDATE app_search_document SET folded=? WHERE id=?').bind(doc.folded,doc.id).run();
   const totals=await d1.prepare(applicationSearchTotalsSql).first();assert.equal(totals.clean,1);assert.equal(totals.documents,totals.postings);
  });
  await t.test('source channels and alias/agency matches select native storage',async()=>{for(const query of ['猫','shibuhal','vspo','İstanbul','a%b_\\','missing'])await compare('searchChannels',[query,24]);});
  await t.test('all sections preserve exact DTOs, visibility, classification and pagination',async()=>{for(const query of ['Apex','abcd','猫','shibuhal','vspo','a%b_\\','İstanbul','雑談','モンハン',''])for(const tab of ['all','channels','streams','archive','songs','clips','clippers'])await compare('runSearch',[query,{tab,page:2}]);});
  await t.test('typeahead and actual command-palette preserve ranking and empty query',async()=>{for(const query of ['Apex','abcd','猫','vspo','a%b_\\','']){await compare('searchStreamSuggestions',[query,8]);await compare('searchStreamSuggestions',[query,5,['live','scheduled']]);const request=()=>new r.NextRequest('https://fixture/api/command-palette/search?q='+encodeURIComponent(query)),p=await source(()=>r.originalPalette.GET(request())),n=await inside(()=>r.palette.GET(request()));assert.equal(n.status,p.status);assert.deepEqual(await n.json(),await p.json());}f.allowed=false;calls=0;const denied=await inside(()=>r.palette.GET(new r.NextRequest('https://fixture/api/command-palette/search?q=Apex')));assert.equal(denied.status,429);assert.equal(calls,0);f.allowed=true;});
  await t.test('rare query uses indexed source arms without whole stream scans',async()=>{
   await inside(()=>r.current.searchStreamSuggestions('不存在',8));const plan=await d1.prepare('EXPLAIN QUERY PLAN '+lastStatement.sql).bind(...lastStatement.params).all();
   assert.equal(plan.results.filter(v=>/SCAN public__stream(?: |$)/.test(v.detail)).length,0,JSON.stringify(plan.results.filter(v=>/public__stream/.test(v.detail))));
  });
  await t.test('atomic title changes, Unicode ranking, delete and failed batch preserve derived index',async()=>{
   const before=await d1.prepare('SELECT title FROM public__stream WHERE id=?').bind(id(102)).first('title'),value='＃日本語 İΣ a%b_\\ '+ '非常に長い検索語'.repeat(6);
   await pg.query('UPDATE stream SET title=$1 WHERE id=$2',[value,id(102)]);await d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind(value,id(102)).run();
   for(const query of ['＃日本語','İΣ','a%b_\\','非常に長い検索語'.repeat(6),'abcefg','vspo'])await compare('searchStreamSuggestions',[query,8]);
   const entries=(await pg.query('SELECT * FROM stream WHERE id=$1',[id(102)])).rows,plan=prepareApplicationSearchVerification('stream',entries);assert.equal((await d1.prepare(plan.sql).bind(...plan.params).first()).verified,1);
   await assert.rejects(d1.batch([d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind('rollbacktitle',id(102)),d1.prepare('UPDATE public__stream SET channel_id=? WHERE id=?').bind(id(999999),id(102))]));assert.equal((await d1.prepare(plan.sql).bind(...plan.params).first()).verified,1);
   await pg.query('UPDATE stream SET title=$1 WHERE id=$2',[before,id(102)]);await d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind(before,id(102)).run();
   await put('stream',[{id:id(600),channel_id:id(1),platform:'youtube',platform_video_id:'deletefixture',title:'削除される歌',status:'ended'}]);await d1.prepare('DELETE FROM public__stream WHERE id=?').bind(id(600)).run();await pg.query('DELETE FROM stream WHERE id=$1',[id(600)]);assert.equal(await d1.prepare('SELECT count(*) n FROM app_search_document WHERE source_id=?').bind(id(600)).first('n'),0);
  });
  await t.test('real import and replay preserve exact source-derived tokens without repeated writes',async()=>{
   const contract=createContract(catalog),query=createExportQuery(contract,'public.stream',{limit:100,maxBytes:262144}),result=await pg.query(query.sql,query.params),row=result.rows[0];
   const exported=row.payload;exported[0].id=id(700);exported[0].platform_video_id='importfixture';
   for(const sql of receiptSchema)await d1.prepare(sql).run();await beginImport(d1,{snapshotId:'search-test',catalogHash:contract.hash});
   const chunk=prepareChunk(contract,{snapshotId:'search-test',catalogHash:contract.hash,table:'public.stream',sequence:0,previousHash:null,rows:[exported[0]]});
   await applyChunk(d1,contract,chunk);const plan=prepareApplicationSearchVerification('stream',[{id:id(700),title:exported[0].title}]);assert.equal((await d1.prepare(plan.sql).bind(...plan.params).first()).verified,1);const replay=await applyChunk(d1,contract,chunk);assert.equal(replay.status,'already-applied');assert.equal(replay.rowsWritten,0);
  });
  await t.test('unfinished scratch refuses both read and new mutation',async()=>{
   await d1.prepare("INSERT INTO app_search_build VALUES(9999,'wrong','','[]')").run();await assert.rejects(inside(()=>r.current.searchChannels('猫')),/freshness/);
   try{await assert.rejects(d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind('must-not-publish',id(102)).run(),/search/);}finally{await d1.prepare('DELETE FROM app_search_build').run();}
  });
  await t.test('excess similarity candidates fail explicitly after one finite query',async()=>{
   const payload=JSON.stringify(Array.from({length:5001},(_,n)=>id(800000+n)));
   await d1.prepare("INSERT INTO app_search_document(kind,source_id,ordinal,folded,trigram_count)SELECT 1,value,0,'cat',4 FROM json_each(?)").bind(payload).run();
   await d1.prepare("INSERT INTO app_search_posting(rowid,literals,trigrams)SELECT id,'k1l3636174','k1t4x202063 k1t4x206361 k1t4x617420 k1t4x636174' FROM app_search_document WHERE kind=1 AND source_id>=?").bind(id(800000)).run();
   try{calls=0;await assert.rejects(inside(()=>r.current.searchChannels('cat')),/candidate budget/);assert.equal(calls,1);}finally{await d1.prepare('DELETE FROM app_search_document WHERE kind=1 AND source_id>=?').bind(id(800000)).run();}
  });
  const gated=(state,ceilingRows=Number.MAX_SAFE_INTEGER)=>fn=>r.withNativeWebStorage({binding,namespace:'search',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,search:{state,ceilingRows,retryAfterSeconds:7}},fn);
  const store=()=>r.getNativeWebStore(r.createD1SearchStore),busy=e=>r.isSearchBusyError(e)&&e.retryAfterSeconds===7;
  const methods=[['matchingChannelIds',['Apex']],['searchChannels',['Apex',8]],['searchCategories',['Apex']],['searchCurrentStreams',['Apex',[]]],['searchArchiveStreams',['Apex',[],{limit:6,offset:0}]],['searchStreamSuggestions',['Apex',8]],['searchClips',['Apex',[],{limit:6,offset:0}]],['searchClipChannels',['Apex',4]],['paletteRecent',[5]]];
  await t.test('a denied scope refuses every store method and the real routes before any D1 call',async()=>{
   for(const [name,args] of methods){calls=0;await assert.rejects(gated('denied')(()=>store()[name](...args)),busy,name);assert.equal(calls,0,name);}
   calls=0;await assert.rejects(gated('denied')(()=>r.current.runSearch('Apex',{tab:'all',page:1})),busy);assert.equal(calls,0);
   for(const [route,path,body] of [[r.palette,'/api/command-palette/search?q=Apex',{channels:[],streams:[],error:'busy'}],[r.suggest,'/api/search?q=Apex',{streams:[],error:'busy'}]]){
    calls=0;const response=await gated('denied')(()=>route.GET(new r.NextRequest('https://fixture'+path)));
    assert.equal(response.status,503);assert.equal(response.headers.get('retry-after'),'7');assert.match(response.headers.get('cache-control'),/no-store/);assert.deepEqual(await response.json(),body);assert.equal(calls,0);
   }
  });
  await t.test('an exempt scope refuses a search but keeps the empty-query palette (F1)',async()=>{
   for(const [name,args] of methods.filter(([name])=>name!=='paletteRecent')){calls=0;await assert.rejects(gated('exempt')(()=>store()[name](...args)),busy,name);assert.equal(calls,0,name);}
   calls=0;const refused=await gated('exempt')(()=>r.palette.GET(new r.NextRequest('https://fixture/api/command-palette/search?q=Apex')));assert.equal(refused.status,503);assert.equal(calls,0);
   // Compared with the ungated native scope: the import subtest above added a D1-only row.
   const request=()=>new r.NextRequest('https://fixture/api/command-palette/search?q='),p=await inside(()=>r.palette.GET(request())),n=await gated('exempt')(()=>r.palette.GET(request()));
   assert.equal(n.status,200);const body=await n.json();assert.ok(body.streams.length>0);assert.deepEqual(body,await p.json());
  });
  await t.test('the meter sees exactly the rows the binding reported',async()=>{
   const expected=await inside(()=>r.current.runSearch('Apex',{tab:'all',page:1}));
   reads=0;calls=0;const [result,usage]=await gated('admitted')(async()=>[await r.current.runSearch('Apex',{tab:'all',page:1}),r.nativeWebUsage()]);
   assert.deepEqual(result,expected);assert.ok(reads>0);assert.deepEqual(usage,{rowsRead:reads,statements:calls,pending:0,unknown:0});
   reads=0;calls=0;const [response,palette]=await gated('admitted')(async()=>{const response=await r.palette.GET(new r.NextRequest('https://fixture/api/command-palette/search?q=Apex'));return [await response.json(),r.nativeWebUsage()];});
   assert.ok(response.streams.length+response.channels.length>0);assert.deepEqual(palette,{rowsRead:reads,statements:calls,pending:0,unknown:0});
  });
  await t.test('a tiny ceiling refuses the second statement of a suggestion',async()=>{
   calls=0;await assert.rejects(gated('admitted',1)(()=>store().searchStreamSuggestions('Apex',8)),busy);assert.equal(calls,1);
  });
  await t.test('D1-only members-only flag marks stream hits isMembersOnly:true and never leaks av',async()=>{
   // Set in D1 only (the source fixture is frozen): video-0 is live, video-4 is the only visible archive. Restored after.
   const flagged=new Set(['video-0','video-4']),seen=new Set(),noAv=v=>{if(Array.isArray(v))v.forEach(noAv);else if(v&&typeof v==='object'&&!(v instanceof Date)){assert.equal(Object.hasOwn(v,'av'),false,JSON.stringify(v));Object.values(v).forEach(noAv);}};
   const check=hits=>{noAv(hits);for(const h of hits){if(flagged.has(h.platformVideoId)){seen.add(h.platformVideoId);assert.equal(h.isMembersOnly,true,h.platformVideoId);}else assert.equal(Object.hasOwn(h,'isMembersOnly'),false,h.platformVideoId);}return hits;};
   const set=v=>d1.prepare("UPDATE public__stream SET is_members_only=? WHERE platform='youtube' AND platform_video_id IN('video-0','video-4')").bind(v).run();
   await set(1);
   try{
    assert.ok(check(await inside(()=>r.current.searchStreamSuggestions('Apex',8))).some(h=>h.platformVideoId==='video-0'));check(await inside(()=>r.current.searchStreamSuggestions('Apex',5,['live','scheduled'])));
    for(const tab of ['all','streams','archive']){const result=await inside(()=>r.current.runSearch('Apex',{tab,page:1}));noAv(result);check([...result.live,...result.upcoming,...result.archive.rows]);}
    const archive=await inside(()=>r.current.runSearch('a%b_\\',{tab:'archive',page:1}));assert.equal(archive.archive.rows.find(h=>h.platformVideoId==='video-4')?.isMembersOnly,true);
    for(const path of ['/api/command-palette/search?q=Apex','/api/command-palette/search?q=']){const response=await inside(()=>r.palette.GET(new r.NextRequest('https://fixture'+path)));assert.equal(response.status,200);noAv(await response.json());}
    const suggest=await inside(()=>r.suggest.GET(new r.NextRequest('https://fixture/api/search?q=Apex')));assert.equal(suggest.status,200);noAv(await suggest.json());
    assert.deepEqual([...seen].sort(),['video-0','video-4']);assert.equal(f.calls,0);
   }finally{await set(0);}
  });
  await t.test('D1-only archive-unavailable stamp marks stream hits archiveUnavailable:true and never leaks av',async()=>{
   // video-4 is the only visible archive; the stamp is set in D1 only and restored after.
   const noAv=v=>{if(Array.isArray(v))v.forEach(noAv);else if(v&&typeof v==='object'&&!(v instanceof Date)){assert.equal(Object.hasOwn(v,'av'),false,JSON.stringify(v));Object.values(v).forEach(noAv);}};
   const set=v=>d1.prepare("UPDATE public__stream SET archive_unavailable_at=? WHERE platform='youtube' AND platform_video_id='video-4'").bind(v).run();
   await set('2026-09-29T12:00:00.000000Z');
   try{
    const archive=await inside(()=>r.current.runSearch('a%b_\\',{tab:'archive',page:1}));noAv(archive);
    const hit=archive.archive.rows.find(h=>h.platformVideoId==='video-4');assert.ok(hit);assert.equal(hit.archiveUnavailable,true);assert.equal(Object.hasOwn(hit,'isMembersOnly'),false);
    for(const h of archive.archive.rows.filter(h=>h.platformVideoId!=='video-4'))assert.equal(Object.hasOwn(h,'archiveUnavailable'),false);
    for(const tab of ['all','streams']){const result=await inside(()=>r.current.runSearch('Apex',{tab,page:1}));noAv(result);for(const h of [...result.live,...result.upcoming])assert.equal(Object.hasOwn(h,'archiveUnavailable'),false);}
    assert.equal(f.calls,0);
   }finally{await set(null);}
  });
  if(process.env.SEARCH_BENCHMARK_OUTPUT)await t.test('30K real source rows preserve original ranking, counts and finite reader cost',async()=>{
   const games=['Apex Legends','VALORANT','Minecraft','Monster Hunter Wilds','Overwatch 2','Stardew Valley','League of Legends','ストリートファイター6','どうぶつの森','雑談'],activities=['朝活ランクで優勝したい！','今日もみんなでのんびり遊ぶ','新シーズン初見プレイ','大会練習チームでがんばる','歌枠リクエストありがとう','イベント振り返りとお知らせ'];
   const report={kind:'offline synthetic 30K actual full-schema search/command-palette benchmark',source:'frozen PostgreSQL original functions with PGlite pg_trgm',node:process.version,count:30000,timingCaveat:'One first and one repeat per backend/query; PostgreSQL measured before D1. Local WASM PG vs workerd RPC is diagnostic, not a hosted latency comparison.',import:{reads:0,writes:0,ms:0,requestBytes:0},probes:[],hostedCalls:0};
   await d1.prepare('DELETE FROM public__stream WHERE id=?').bind(id(700)).run();
   const baseline=(await d1.prepare('SELECT 1').run()).meta.size_after;
   for(let begin=1;begin<=30000;begin+=100){
    const items=Array.from({length:100},(_,n)=>{const i=begin+n;return{id:id(10000+i),channel_id:id(i%2+1),platform_video_id:'benchmark-'+i,title:`【${games[i%games.length]}】${activities[Math.floor(i/10)%activities.length]} / 配信者${i%60} ぶいすぽっ！ ${i%997===0?'渡り廊下の秘密 ':''}#${i}`,at:new Date(Date.UTC(2025,0,1)+i*1000).toISOString().replace('Z','000Z'),game:games[i%games.length]}}),payload=JSON.stringify(items),start=performance.now();
    await pg.query(`INSERT INTO stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,actual_end_at)SELECT id::uuid,channel_id::uuid,'youtube',platform_video_id,title,'ended',at::timestamptz,at::timestamptz FROM json_to_recordset($1::json)AS x(id text,channel_id text,platform_video_id text,title text,at text)`,[payload]);
    await pg.query(`INSERT INTO stream_classification(stream_id,stream_type,game_canonical,confidence,model,raw_json)SELECT id::uuid,'gaming',game,1,'fixture','{}'::jsonb FROM json_to_recordset($1::json)AS x(id text,game text)`,[payload]);
    const receipts=await d1.batch([d1.prepare(`INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,status,actual_start_at,actual_end_at)SELECT json_extract(value,'$.id'),json_extract(value,'$.channel_id'),'youtube',json_extract(value,'$.platform_video_id'),json_extract(value,'$.title'),'ended',json_extract(value,'$.at'),json_extract(value,'$.at')FROM json_each(?)`).bind(payload),d1.prepare(`INSERT INTO public__stream_classification(stream_id,stream_type,game_canonical,confidence,model,raw_json)SELECT json_extract(value,'$.id'),'gaming',json_extract(value,'$.game'),1,'fixture','{}'FROM json_each(?)`).bind(payload)]);
    report.import.reads+=receipts.reduce((n,r)=>n+r.meta.rows_read,0);report.import.writes+=receipts.reduce((n,r)=>n+r.meta.rows_written,0);report.import.ms+=performance.now()-start;report.import.requestBytes+=Buffer.byteLength(payload)*2;report.totalDbBytes=receipts.at(-1).meta.size_after;
    if(begin%5000===1)process.stdout.write('local application search benchmark '+(begin+99)+' rows\n');
   }report.growthBytes=report.totalDbBytes-baseline;
   for(const query of ['渡り廊下の秘密','Apex','vspo','配信','猫','不存在',''])for(const name of ['searchStreamSuggestions','runSearch'])for(const pass of ['first','repeat']){
    calls=reads=writes=bytes=0;const args=name==='runSearch'?[query,{tab:'archive',page:2}]:[query,8],pgStart=performance.now(),original=await source(()=>r.original[name](...args)),pgMs=performance.now()-pgStart,start=performance.now(),actual=await inside(()=>r.current[name](...args));assert.deepEqual(actual,original);report.probes.push({name,query,pass,pgMs,calls,reads,writes,bytes,ms:performance.now()-start,resultHash:createHash('sha256').update(JSON.stringify(actual)).digest('hex')});
   }writeFileSync(process.env.SEARCH_BENCHMARK_OUTPUT,JSON.stringify(report,null,2)+'\n');assert.ok(report.probes.filter(p=>p.name==='searchStreamSuggestions'&&p.query==='配信').every(p=>p.reads<800000),'substring ranking must avoid redundant exact-score scans');
  });
  await t.test('invalid receipt fails once with no PostgreSQL retry',async()=>{mode='metrics';calls=0;await assert.rejects(inside(()=>r.current.searchChannels('Apex')));assert.equal(calls,1);mode=null;});
 }finally{await mf?.dispose();await pg?.close();delete globalThis.__search;rmSync(dir,{recursive:true,force:true});}
});
