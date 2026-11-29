import test from 'node:test';import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';import {createRequire} from 'node:module';import {tmpdir} from 'node:os';import {fileURLToPath,pathToFileURL} from 'node:url';import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url))),req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const NOW='2026-09-30T00:00:00.000Z',TODAY='2026-09-29',id=n=>'ad000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
const at=(n,micros='000')=>new Date(Date.parse('2026-09-01T00:00:00Z')+n*1000).toISOString().replace(/\.(\d{3})Z$/,'.$1'+micros+'Z');
const tables=['channel','channel_platform_link','stream','external_streamer','stream_collaborator','youtube_quota_usage','youtube_admission_day','youtube_status_control'];
// name → [frozen fixture, frozen export, arguments used for the generic checks]
const readers={adminOverviewCounts:['home',[]],adminChannelRows:['channels',[]],adminStreamRows:['streams',[]],adminCollaboratorQueue:['collaborators',['pending']],adminExternalStreamers:['external-streamers',['pending']],adminQuotaReport:['quota',[TODAY]]};
const pages={HomePage:'page',ChannelsPage:'channels/page',StreamsPage:'streams/page',CollaboratorsPage:'collaborators/page',ExternalStreamersPage:'external-streamers/page',QuotaPage:'quota/page'};
const orgSlugs="('vspo-official','vspo-en')";
// The source leaves these orders to the planner; every other order is compared exactly.
const byStatus=rows=>[...rows].sort((a,b)=>a.status<b.status?-1:a.status>b.status?1:0);
const stable=v=>JSON.stringify(v,function(k,x){return this[k] instanceof Date?{$date:this[k].toISOString()}:x;});
/** Same sequence of sort keys; rows sharing a key (a tie the source does not order) may permute. */
function sameOrder(native,source,key,label){
 assert.deepEqual(native.map(key),source.map(key),label+' sort keys');
 for(let i=0;i<source.length;){let j=i;while(j<source.length&&stable(key(source[j]))===stable(key(source[i])))j++;
  const sort=rows=>rows.slice(i,j).sort((a,b)=>stable(a)<stable(b)?-1:1);assert.deepEqual(sort(native),sort(source),label+' rows '+i+'..'+(j-1));i=j;}
}
test('admin page reads keep the source rows, order, limits and authorization on D1',{timeout:600000},async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-web-admin-pages-');let pg,mf;const f=globalThis.__adminPages={pg:null,pgCalls:0,session:{roles:['admin']},sessions:0,redirects:[],today:TODAY};
 try{
  const entry=Object.keys(readers).map(n=>`export * as ${n}Source from 'source:${readers[n][0]}';`).join('')+Object.entries(pages).map(([n,p])=>`export {default as ${n}} from './apps/web/app/(account)/admin/${p}.tsx';`).join('')
   +`export * as current from './apps/web/lib/admin/page-queries.ts';export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';export {POSTGRES_TEXT_PROFILE} from '@tsukimi/db/d1';export {withQueryAbort} from '@tsukimi/db';export {renderToStaticMarkup} from 'react-dom/server';`;
  const stubs={
   db:`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';export function getDb(){assertPostgresStorageAllowed();globalThis.__adminPages.pgCalls++;if(!globalThis.__adminPages.pg)throw Error('Forbidden PG fallback');return globalThis.__adminPages.pg}`,
   platform:`export * from './packages/platform/src/index.ts';export const youtubeQuotaDay=()=>globalThis.__adminPages.today;`,
   pg:'export default function(){throw Error("Hosted PG forbidden")}',
   session:'export async function getSession(){globalThis.__adminPages.sessions++;return globalThis.__adminPages.session}export const isAdmin=s=>s?.roles?.includes("admin")===true',
   navigation:'export function redirect(to){globalThis.__adminPages.redirects.push(to);throw Object.assign(Error("NEXT_REDIRECT"),{digest:"NEXT_REDIRECT;"+to})}',
   link:`import {createElement} from 'react';export default function Link({href,prefetch,children,...rest}){return createElement('a',{href,...rest},children)}`,
   // Client rows are replaced by a marker that prints exactly the props the page hands them.
   row:`import {createElement} from 'react';const Row=props=>createElement('data',{value:JSON.stringify(props,function(k,v){return this[k] instanceof Date?{$date:this[k].toISOString()}:v})});export const ChannelRow=Row,CollaboratorRow=Row,ExternalStreamerRow=Row,StreamHideToggle=Row;`,
  };
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:entry},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'apps/web/node_modules'],tsconfig:root+'apps/web/tsconfig.json',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"'},logLevel:'silent',banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^source:/},a=>({path:a.path.slice(7),namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/web-admin-pages-'+a.path+'-source.ts','utf8'),resolveDir:root+'apps/web/lib/admin',loader:'ts'}));
   const alias={'@tsukimi/db':'db','@tsukimi/platform':'platform',postgres:'pg','next/navigation':'navigation','next/link':'link','./_row':'row','./_toggle':'row'};
   b.onResolve({filter:/.*/},a=>a.path==='./session'&&a.importer.endsWith('/lib/auth/admin.ts')?{path:'session',namespace:'offline'}:alias[a.path]?{path:alias[a.path],namespace:'offline'}:undefined);
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:stubs[a.path],loader:'js'}));
  }}]});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {PGlite}=req('@electric-sql/pglite'),{pg_trgm}=req('@electric-sql/pglite/contrib/pg_trgm'),{drizzle}=req('drizzle-orm/pglite');pg=new PGlite({extensions:{pg_trgm}});await pg.exec('CREATE EXTENSION pg_trgm;SET search_path=public,pg_catalog');
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  for(const name of tables){const table=catalog.tables.find(x=>x.name===name&&x.schema==='public'),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u'].includes(c.kind)||c.kind==='f'&&tables.includes(c.refTable)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');for(const i of table.indexes.filter(i=>!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);}
  await pg.exec('CREATE VIEW youtube_quota_report AS '+catalog.tables.find(x=>x.name==='youtube_quota_report'&&x.kind==='v').viewDefinition);
  const pgDb=drizzle(pg),sourceDb=new Proxy(pgDb,{get(target,key){if(key==='execute')return async sql=>(await target.execute(sql)).rows;const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'admin-pages',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'admin-pages'}}]}),telemetry:{enabled:false}});const db=await mf.getD1Database('DB');
  for(const statement of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await db.prepare(statement.sql.replace(/(strftime\('[^']+',|datetime\(|date\()'now'/g,"$1'"+NOW+"'")).run();
  let calls=0,reads=0,writes=0,bytes=0,mode=null,log=[],nativeMs=0;const raw=new WeakMap(),wrap=(s,sql,args=[])=>{const w={bind:(...v)=>wrap(s.bind(...v),sql,v),sql,args};raw.set(w,s);return w;};
  const binding={prepare:sql=>wrap(db.prepare(sql),sql),batch:async ss=>{calls++;const rs=await db.batch(ss.map(s=>raw.get(s)));rs.forEach((v,i)=>{reads+=v.meta.rows_read;writes+=v.meta.rows_written;log.push({sql:ss[i].sql,args:ss[i].args,rows:v.results.length,read:v.meta.rows_read});});bytes+=Buffer.byteLength(JSON.stringify(rs));
   if(mode==='lost')throw Error('Lost admin page reply');if(mode==='metrics')delete rs[0].meta.rows_read;if(mode==='writes')rs[0].meta.rows_written=1;if(mode==='failed')rs[0].success=false;if(mode==='short')rs.pop();if(mode==='shape')rs[0].results='rows';return rs;}};
  const reset=()=>{calls=reads=writes=bytes=0;log=[];f.pgCalls=0;};
  const inside=fn=>r.withNativeWebStorage({binding,namespace:'admin-pages',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3},fn),original=async fn=>{f.pg=sourceDb;try{return await fn()}finally{f.pg=null}};
  const d1Value=(table,k,v)=>{const c=table.columns.find(c=>c.name===k);return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;};
  const put=async(name,rows)=>{const table=catalog.tables.find(t=>t.name===name&&t.schema==='public'),sets=new Map();for(const row of rows){const key=Object.keys(row).join(',');if(!sets.has(key))sets.set(key,[]);sets.get(key).push(row);}
   for(const [key,group]of sets){const keys=key.split(',');for(let i=0;i<group.length;i+=200){const part=group.slice(i,i+200);
    await pg.query('INSERT INTO '+q(name)+'('+keys.map(q).join(',')+') SELECT '+keys.map(q).join(',')+' FROM json_populate_recordset(NULL::'+q(name)+',$1::json)',[JSON.stringify(part)]);
    await db.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+') SELECT '+keys.map((_,n)=>"json_extract(j.value,'$["+n+"]')").join(',')+' FROM json_each(?) j').bind(JSON.stringify(part.map(row=>keys.map(k=>d1Value(table,k,row[k]))))).run();}}};
  const change=async(pgSql,d1Sql,args=[])=>{await pg.query(pgSql,args);await db.prepare(d1Sql).bind(...args).run();};
  /** Frozen source, the moved PostgreSQL path and the native path for one reader call. */
  const run=async(name,...args)=>{const frozen=r[name+'Source'][name+'Source'];reset();const source=await original(()=>frozen(...args));const moved=await original(()=>r.current[name](...args));assert.ok(f.pgCalls>0);assert.equal(calls,0,name+' must not reach D1 without a native scope');assert.deepEqual(moved,source,name+' moved PostgreSQL path');
   // PGlite runs synchronously and can hold Node's event loop for seconds on the large fixture. Yield once so
   // Miniflare's HTTP pool sees the keep-alive socket workerd closed meanwhile; reusing it fails with ECONNRESET.
   await new Promise(setImmediate);
   reset();const began=performance.now(),native=await inside(()=>r.current[name](...args));nativeMs=Math.round(performance.now()-began);assert.equal(f.pgCalls,0,name+' must not reach PostgreSQL under native scope');assert.equal(calls,1,name+' is one D1 batch');assert.equal(writes,0);return {native,source};};
  const fields=(native,source,label)=>{if(source.length)assert.deepEqual(Object.keys(native[0]),Object.keys(source[0]),label+' field order');};
  const channel=(n,slug,display_name,extra={})=>({id:id(n),slug,display_name,primary_platform:'youtube',is_active:true,review_status:'approved',created_at:at(n),...extra});
  const link=(n,channel,platform,platform_channel_id,platform_handle=null)=>({id:id(n),channel_id:id(channel),platform,platform_channel_id,platform_handle});
  const stream=(n,channel,extra={})=>({id:id(n),channel_id:id(channel),platform:'youtube',platform_video_id:'video'+n,title:'配信 '+n,status:'ended',created_at:at(n),...extra});
  const external=(n,raw_name,extra={})=>({id:id(n),raw_name,review_status:'pending',created_at:at(n),...extra});
  const collab=(n,stream_id,raw_name,extra={})=>({id:id(n),stream_id:id(stream_id),raw_name,confidence:0.85,review_status:'pending',created_at:at(n),...extra});
  // Independent per-pair oracle: the source scoring expressions evaluated by real pg_trgm for one name.
  const pools=new Map(),pool=async name=>{if(!pools.has(name)){
   const roster=await pg.query(`SELECT ch.id::text AS id,ch.display_name AS label,GREATEST(similarity(ch.display_name,$1),COALESCE(similarity(ch.slug,$1),0),COALESCE(similarity(regexp_replace(ch.x_handle,'^@',''),$1),0),COALESCE((SELECT MAX(similarity(a,$1)) FROM unnest(ch.aliases) AS a),0))::float AS score FROM channel ch WHERE ch.is_active=true AND ch.review_status='approved' AND ch.slug NOT IN ${orgSlugs}`,[name]);
   const ext=await pg.query(`SELECT es.id::text AS id,COALESCE(es.display_name,es.raw_name)||COALESCE(' (@'||es.platform_handle||')','')||CASE WHEN es.review_status='approved' THEN '' ELSE ' ['||es.review_status||']' END AS label,GREATEST(similarity(COALESCE(es.display_name,''),$1),similarity(es.raw_name,$1),COALESCE(similarity(es.platform_handle,$1),0))::float AS score FROM external_streamer es`,[name]);
   pools.set(name,{rosterCandidates:new Map(roster.rows.map(v=>[v.id,v])),externalCandidates:new Map(ext.rows.map(v=>[v.id,v]))});}return pools.get(name);};
  /** Queue parity that tolerates only what the source leaves undefined: equal-score candidates and equal-time rows. */
  const queue=async(native,source,label)=>{
   assert.equal(native.rows.length,source.rows.length,label+' row count');fields(native.rows,source.rows,label);assert.deepEqual(byStatus(native.countsRows),byStatus(source.countsRows),label+' counts');
   const strip=row=>({...row,rosterCandidates:row.rosterCandidates.map(c=>c.score),externalCandidates:row.externalCandidates.map(c=>c.score)});
   // The page never shows created_at, so ties are located from the oracle itself.
   const times=new Map((await pg.query('SELECT id::text AS id,created_at::text AS t FROM stream_collaborator')).rows.map(v=>[v.id,v.t]));
   sameOrder(native.rows.map(strip),source.rows.map(strip),row=>times.get(row.id),label);
   let ties=0;for(const row of native.rows){const expected=source.rows.find(v=>v.id===row.id),oracle=await pool(row.rawName);
    for(const [kind,floor]of [['rosterCandidates',0],['externalCandidates',0.2]]){const mine=row[kind],theirs=expected[kind];
     assert.ok(mine.length<=3);assert.equal(new Set(mine.map(c=>c.id)).size,mine.length,label+' distinct candidates');
     for(const c of mine){assert.deepEqual(Object.keys(c),['id','label','score']);assert.ok(c.score>floor);assert.deepEqual({...c},{...oracle[kind].get(c.id)},label+' candidate is a real pool member with the real pg_trgm score');}
     const cut=theirs.length===3?theirs[2].score:-1,forced=theirs.filter(c=>c.score>cut);
     for(const c of forced)if(forced.filter(v=>v.score===c.score).length===[...oracle[kind].values()].filter(v=>v.score===c.score).length)assert.ok(mine.some(v=>v.id===c.id),label+' keeps every candidate the source must include');
     if(stable(mine)!==stable(theirs))ties++;}}
   return ties;};

  await t.test('empty tables return the source empties through one batch each',async()=>{
   for(const [name,[,args]]of Object.entries(readers)){const {native,source}=await run(name,...args);assert.deepEqual(native,source,name);}
   for(const status of ['approved','rejected']){const {native,source}=await run('adminCollaboratorQueue',status);assert.deepEqual(native,source);}
   for(const status of ['approved','rejected','all']){const {native,source}=await run('adminExternalStreamers',status);assert.deepEqual(native,source);}
  });

  await put('channel',[
   channel(1,'kaga-nazuna','花芽なずな',{aliases:['なずな','Nazuna Kaga','なずぴ'],x_handle:'@nazuna_kaga',avatar_url:'https://yt3.ggpht.com/nazuna',description:'長い説明 '.repeat(600)}),
   channel(2,'ichinose-uruha','一ノ瀬うるは',{aliases:['うるは',null,'Uruha'],primary_platform:'twitch'}),
   channel(3,'vspo-official','ぶいすぽっ!【公式】 Nazuna',{aliases:['なずな']}),
   channel(4,'inactive-nazuna','なずな Inactive',{is_active:false}),
   channel(5,'pending-nazuna','なずな Pending',{review_status:'pending'}),
   channel(6,'rejected-nazuna','なずな Rejected',{review_status:'rejected'}),
   channel(7,'kaga-sumire','花芽すみれ',{aliases:null,x_handle:'sumire_kaga',created_at:'2026-09-01T00:00:07.123999Z'}),
   channel(8,'eclair','ÉCLAIR ÀÉÎÕÜ Straße',{aliases:['Ｅｃｌａｉｒ'],x_handle:'@@double'}),
   channel(9,'vspo-en','VSPO! EN',{aliases:['qtaro']}),
  ]);
  await put('channel_platform_link',[link(11,1,'youtube','UCnazuna','@nazuna'),link(12,2,'twitch','uruha_ichinose'),link(13,3,'youtube','UCofficial','@vspo'),link(18,8,'youtube','UCeclair')]);
  await put('stream',[stream(100,1,{title:'コラボ配信【花芽なずな】',description:'概要 '.repeat(800)}),stream(101,2,{platform:'twitch',status:'live',title:'Ranked with friends'}),stream(102,1,{status:'scheduled',is_hidden:true,hidden_reason:'upstream_gone'}),stream(103,7,{title:'"quoted" <b>title</b> & more'})]);
  await put('external_streamer',[
   external(200,'qtaro',{display_name:'qtaro',platform:'twitch',platform_handle:'@qtaro',platform_channel_id:'qtaro',channel_url:'https://twitch.tv/qtaro',avatar_url:'https://static-cdn.jtvnw.net/qtaro',review_status:'approved',first_seen_stream_id:id(100)}),
   external(201,'スタンミ'),
   external(202,'vodkavdk',{display_name:'Vodka',platform:'twitch',platform_handle:'vodkavdk4',review_status:'rejected',first_seen_stream_id:id(101)}),
   external(203,'SHAKA',{display_name:'釈迦 SHAKA',platform:'youtube',platform_handle:'@fps_shaka',first_seen_stream_id:id(102)}),
   external(204,'スタンミじゃぱん',{display_name:'スタンミ JAPAN',platform_handle:'sutanmi',review_status:'approved'}),
   external(205,'Éclair Fan Club',{review_status:'approved',platform_handle:'eclairfan'}),
   external(206,'kaga',{display_name:'KAGA Gaming',review_status:'rejected'}),
  ]);
  await put('stream_collaborator',[
   collab(1000,100,'なずな'),collab(1001,100,'qtaro',{confidence:0.5}),collab(1002,100,'Kaga Nazuna',{confidence:1}),collab(1003,100,'★☆',{confidence:0.333}),collab(1004,100,'SHAKA'),collab(1005,100,'vodka vdk'),collab(1006,100,'éclair'),collab(1007,100,'スタンミ'),collab(1008,100,'花芽なず',{created_at:at(1008,'123')}),collab(1009,100,'NAZUNA_KAGA',{created_at:at(1008,'124')}),
   collab(1010,101,'うるは',{matched_channel_id:id(2),match_score:0.9}),collab(1011,101,'qtaro',{external_streamer_id:id(200)}),
   collab(1012,101,'なずな',{review_status:'approved',matched_channel_id:id(1)}),collab(1013,102,'qtaro',{review_status:'approved',external_streamer_id:id(200)}),collab(1014,102,'Unknown Guest',{review_status:'approved'}),
   collab(1015,100,'Sumire Kaga',{review_status:'rejected'}),collab(1016,103,'SHAKA',{review_status:'rejected',external_streamer_id:id(203)}),
  ]);
  await put('youtube_status_control',[{id:true,mode:'fast',generation:6,strict_since:'2026-09-27',entered_at:at(0)}]);
  await put('youtube_quota_usage',['2026-09-22','2026-09-23','2026-09-25','2026-09-26','2026-09-27','2026-09-29'].flatMap((usage_date,i)=>[{usage_date,api_key_suffix:'key001',units_used:100+i,calls_count:90+i},{usage_date,api_key_suffix:'key002',units_used:7000+i,calls_count:500+i}]));
  await put('youtube_admission_day',[{usage_date:'2026-09-27',ordinary:1200,status:300,search:4},{usage_date:'2026-09-28',ordinary:0,status:0,search:0},{usage_date:'2026-09-29',ordinary:44000,status:6000,search:12,comments:30}]);

  await t.test('overview counts match the source groups; their order is the one thing the source leaves open',async()=>{
   const {native,source}=await run('adminOverviewCounts');assert.deepEqual(Object.keys(native),Object.keys(source));
   for(const key of ['channelCounts','streamCounts']){fields(native[key],source[key],key);assert.deepEqual(byStatus(native[key]),byStatus(source[key]),key);}
   assert.deepEqual(native.channelCounts,[{status:'pending',count:1},{status:'approved',count:7},{status:'rejected',count:1}]);assert.deepEqual(native.streamCounts,[{status:'scheduled',count:1},{status:'live',count:1},{status:'ended',count:2}]);
   t.diagnostic(JSON.stringify({case:'source group order (unspecified by the query)',channel:source.channelCounts.map(v=>v.status),stream:source.streamCounts.map(v=>v.status)}));
  });
  await t.test('channels and streams keep rows, dates, booleans, joins and newest-first order',async()=>{
   let {native,source}=await run('adminChannelRows');fields(native,source,'channels');assert.deepEqual(native,source);assert.ok(native[0].createdAt instanceof Date);assert.equal(native.find(v=>v.id===id(7)).platformChannelId,null);assert.equal(native.find(v=>v.id===id(4)).isActive,false);
   ({native,source}=await run('adminStreamRows'));fields(native,source,'streams');assert.deepEqual(native,source);assert.equal(native.find(v=>v.id===id(102)).isHidden,true);assert.deepEqual(native.map(v=>v.id),[103,102,101,100].map(id));
   // A second platform link makes two rows with one created_at: the source does not order them.
   await put('channel_platform_link',[link(14,1,'twitch','nazuna_kaga','nazuna_kaga')]);await put('channel',[channel(20,'same-time','Same Time',{created_at:at(8)})]);
   ({native,source}=await run('adminChannelRows'));assert.equal(native.length,11);sameOrder(native,source,v=>v.createdAt.getTime(),'channels with ties');
   assert.deepEqual(native.filter(v=>v.id===id(1)).map(v=>v.platformChannelId),['UCnazuna','nazuna_kaga']);assert.deepEqual(native.slice(1,3).map(v=>v.id),[id(20),id(8)],'equal created_at falls back to id, newest id first');
  });
  await t.test('collaborator queue ranks the same roster and external candidates with real pg_trgm scores',async()=>{
   for(const status of ['pending','approved','rejected']){const {native,source}=await run('adminCollaboratorQueue',status);
    // Precondition for exact equality: no candidate tie at or inside the top three, no equal created_at.
    const tied=[];for(const row of source.rows){const oracle=await pool(row.rawName);for(const [kind,floor]of [['rosterCandidates',0],['externalCandidates',0.2]]){const top=[...oracle[kind].values()].filter(v=>v.score>floor).sort((a,b)=>b.score-a.score).slice(0,4);if(new Set(top.map(v=>v.score)).size!==top.length)tied.push([row.rawName,kind,top.map(v=>v.label+' '+v.score)]);}}assert.deepEqual(tied,[],'fixture ties');
    assert.deepEqual(native,source,status);assert.equal(await queue(native,source,status),0);}
   const {native}=await run('adminCollaboratorQueue','pending'),row=name=>native.rows.find(v=>v.rawName===name);
   assert.deepEqual(native.rows.map(v=>v.id),[1009,1008,1007,1006,1005,1004,1003,1002,1001,1000].map(id));
   assert.deepEqual(row('なずな').rosterCandidates[0],{id:id(1),label:'花芽なずな',score:1});assert.ok(row('なずな').rosterCandidates.every(c=>![3,4,5,6].map(id).includes(c.id)),'org, inactive and unapproved channels are not candidates');
   assert.deepEqual(row('qtaro').externalCandidates,[{id:id(200),label:'qtaro (@@qtaro)',score:1}]);assert.deepEqual(row('qtaro').rosterCandidates,[]);
   assert.deepEqual(row('★☆'),{id:id(1003),rawName:'★☆',confidence:0.333,reviewStatus:'pending',hasRosterMatch:false,hasExternalMatch:false,streamId:id(100),videoId:'video100',streamPlatform:'youtube',streamTitle:'コラボ配信【花芽なずな】',hostName:'花芽なずな',rosterCandidates:[],externalCandidates:[]});
   assert.equal(row('SHAKA').externalCandidates[0].label,'釈迦 SHAKA (@@fps_shaka) [pending]');assert.equal(row('vodka vdk').externalCandidates[0].label,'Vodka (@vodkavdk4) [rejected]');assert.equal(row('スタンミ').externalCandidates[0].label,'スタンミ [pending]');
   assert.equal(row('éclair').rosterCandidates[0].id,id(8));assert.equal(row('NAZUNA_KAGA').rosterCandidates[0].score,1);
   assert.deepEqual(byStatus(native.countsRows),[{status:'approved',pending_unmatched:1,total:3},{status:'pending',pending_unmatched:10,total:12},{status:'rejected',pending_unmatched:1,total:2}]);
  });
  await t.test('candidate and time ties stay inside what the source allows',async()=>{
   await put('channel',[channel(30,'twin-a','Twin Star'),channel(31,'twin-b','Twin Star'),channel(32,'twin-c','Twin Star'),channel(33,'twin-d','Twin Star')]);
   await put('external_streamer',[external(230,'Twin Star One',{platform_handle:'twin1'}),external(231,'Twin Star Two',{platform_handle:'twin2'}),external(232,'Twin Star Six',{platform_handle:'twin6'}),external(233,'Twin Star Ten',{platform_handle:'twin0'})]);
   await put('stream_collaborator',[collab(1030,103,'Twin Star',{created_at:at(2000)}),collab(1031,102,'Twin Star',{created_at:at(2000)}),collab(1032,101,'Twin Star',{created_at:at(2000)})]);pools.clear();
   const {native,source}=await run('adminCollaboratorQueue','pending');const ties=await queue(native,source,'ties');t.diagnostic(JSON.stringify({case:'tie fixture',rowsWhereSourcePickedAnotherEqualCandidate:ties}));
   assert.deepEqual(native.rows.slice(0,3).map(v=>v.id),[1032,1031,1030].map(id),'equal created_at falls back to id, newest id first');
   assert.deepEqual(native.rows[0].rosterCandidates.map(c=>c.id),[30,31,32].map(id),'equal scores fall back to candidate id');assert.deepEqual(native.rows[0].rosterCandidates.map(c=>c.score),[1,1,1]);
  });
  await t.test('external streamer tabs keep joins, mention counts, NULL first-seen streams and counts',async()=>{
   for(const status of ['pending','approved','rejected','all']){const {native,source}=await run('adminExternalStreamers',status);assert.deepEqual(Object.keys(native),['rows','counts']);fields(native.rows,source.rows,status);fields(native.counts,source.counts,status);assert.deepEqual(native.rows,source.rows,status);assert.deepEqual(byStatus(native.counts),byStatus(source.counts));}
   const {native}=await run('adminExternalStreamers','all');assert.deepEqual(native.rows.map(v=>v.id),[233,232,231,230,206,205,204,203,202,201,200].map(id));
   assert.deepEqual(native.rows.at(-1),{id:id(200),rawName:'qtaro',displayName:'qtaro',platform:'twitch',channelUrl:'https://twitch.tv/qtaro',platformHandle:'@qtaro',platformChannelId:'qtaro',avatarUrl:'https://static-cdn.jtvnw.net/qtaro',reviewStatus:'approved',createdAt:new Date(at(200)),firstSeenStreamId:id(100),firstSeenVideoId:'video100',firstSeenPlatform:'youtube',firstSeenTitle:'コラボ配信【花芽なずな】',firstSeenHost:'花芽なずな',mentionCount:2});
   assert.deepEqual(native.rows.find(v=>v.id===id(201)),{id:id(201),rawName:'スタンミ',displayName:null,platform:null,channelUrl:null,platformHandle:null,platformChannelId:null,avatarUrl:null,reviewStatus:'pending',createdAt:new Date(at(201)),firstSeenStreamId:null,firstSeenVideoId:null,firstSeenPlatform:null,firstSeenTitle:null,firstSeenHost:null,mentionCount:0});
  });
  await t.test('quota report follows the view, the Pacific day argument and the six-day window',async()=>{
   const check=async day=>{const {native,source}=await run('adminQuotaReport',day);assert.deepEqual(Object.keys(native),['todayRows','trend']);fields(native.todayRows,source.todayRows,day);fields(native.trend,source.trend,day);assert.deepEqual([...native.todayRows],[...source.todayRows],day);assert.deepEqual([...native.trend],[...source.trend],day);return native;};
   let native=await check(TODAY);assert.deepEqual(native.todayRows,[{apiKeySuffix:'shared',unitsUsed:50000,callsCount:50012}]);
   assert.deepEqual(native.trend,[{date:'2026-09-29',total_units:50000,total_calls:50012},{date:'2026-09-28',total_units:0,total_calls:0},{date:'2026-09-27',total_units:1500,total_calls:1504},{date:'2026-09-26',total_units:7106,total_calls:596},{date:'2026-09-25',total_units:7104,total_calls:594},{date:'2026-09-23',total_units:7102,total_calls:592}]);
   for(const day of ['2026-09-26','2026-09-28','2026-09-30','2026-10-05','2026-03-01','2024-03-01'])await check(day);
   // Before strict accounting starts the per-key rows are the report.
   await change("UPDATE youtube_status_control SET mode='legacy',strict_since=NULL","UPDATE public__youtube_status_control SET mode='legacy',strict_since=NULL");native=await check(TODAY);assert.deepEqual(native.todayRows.map(v=>v.apiKeySuffix),['shared','key002','key001']);
   await change('DELETE FROM youtube_status_control','DELETE FROM public__youtube_status_control');await check(TODAY);await check('2026-09-27');
   for(const bad of ['2026-02-30','not-a-day','']){await assert.rejects(original(()=>r.current.adminQuotaReport(bad)));reset();await assert.rejects(inside(()=>r.current.adminQuotaReport(bad)));assert.equal(calls,0);assert.equal(f.pgCalls,0);}
   await put('youtube_status_control',[{id:true,mode:'fast',generation:6,strict_since:'2026-09-27',entered_at:at(0)}]);
  });
  await t.test('an unknown status never reaches either database as a filter',async()=>{
   for(const [name,bad]of [['adminCollaboratorQueue','all'],['adminCollaboratorQueue',"pending' OR '1'='1"],['adminExternalStreamers','hidden']]){await assert.rejects(original(()=>r.current[name](bad)));reset();await assert.rejects(inside(()=>r.current[name](bad)));assert.equal(calls,0);assert.equal(f.pgCalls,0);}
  });

  const render=async(name,props)=>r.renderToStaticMarkup(await r[name](props)),search=status=>({searchParams:Promise.resolve(status===undefined?{}:{status})});
  const views=[['HomePage'],['ChannelsPage'],['StreamsPage'],['CollaboratorsPage',undefined],['CollaboratorsPage','approved'],['CollaboratorsPage','rejected'],['CollaboratorsPage','bogus'],['ExternalStreamersPage',undefined],['ExternalStreamersPage','approved'],['ExternalStreamersPage','rejected'],['ExternalStreamersPage','all'],['QuotaPage']];
  await t.test('the actual pages render the same markup from either store and redirect non-admins before any read',async()=>{
   // Remove the deliberate ties first: the pages print rows in reader order.
   await change('DELETE FROM channel_platform_link WHERE id=$1','DELETE FROM public__channel_platform_link WHERE id=?',[id(14)]);await change('DELETE FROM channel WHERE id=$1','DELETE FROM public__channel WHERE id=?',[id(20)]);
   for(const n of [1030,1031,1032])await change('DELETE FROM stream_collaborator WHERE id=$1','DELETE FROM public__stream_collaborator WHERE id=?',[id(n)]);for(const n of [30,31,32,33])await change('DELETE FROM channel WHERE id=$1','DELETE FROM public__channel WHERE id=?',[id(n)]);for(const n of [230,231,232,233])await change('DELETE FROM external_streamer WHERE id=$1','DELETE FROM public__external_streamer WHERE id=?',[id(n)]);pools.clear();
   // Status groups have no source order; compare that one list as a set.
   const groups=html=>html.replace(/(?:<li class="flex justify-between[^>]*>.*?<\/li>)+/g,m=>m.match(/<li class="flex justify-between[^>]*>.*?<\/li>/g).sort().join(''));
   for(const [name,status]of views){const props=['CollaboratorsPage','ExternalStreamersPage'].includes(name)?search(status):undefined;
    f.session={roles:['admin']};f.sessions=0;reset();const source=await original(()=>render(name,props));assert.equal(f.sessions,1);assert.ok(f.pgCalls>0);assert.equal(calls,0);
    f.sessions=0;reset();const native=await inside(()=>render(name,props));assert.equal(f.sessions,1,name+' checks the session exactly once');assert.equal(f.pgCalls,0);assert.equal(calls,1,name+' reads D1 once');
    assert.equal(name==='HomePage'?groups(native):native,name==='HomePage'?groups(source):source,name+' '+status);assert.ok(native.length>200);
    for(const [session,to]of [[null,'/login?next=%2Fadmin'],[{roles:['moderator']},'/'],[{roles:[]},'/']]){f.session=session;f.redirects=[];reset();await assert.rejects(inside(()=>render(name,props)),/NEXT_REDIRECT/);await assert.rejects(original(()=>render(name,props)),/NEXT_REDIRECT/);assert.deepEqual(f.redirects,[to,to]);assert.equal(calls,0,name+' must not read D1 for a non-admin');assert.equal(f.pgCalls,0,name+' must not read PostgreSQL for a non-admin');}}
   f.session={roles:['admin']};
   const html=await inside(()=>render('CollaboratorsPage',search()));assert.match(html,/Pending \(10\)/);assert.match(html,/Approved \(3\)/);assert.match(html,/Rejected \(2\)/);
   const quota=await inside(()=>render('QuotaPage'));assert.match(quota,/50,000/);assert.match(quota,/83\.3% of limit/);assert.match(quota,/limit 60,000 units/);
  });
  await t.test('failed, malformed or lost D1 replies throw once with no retry and no PostgreSQL fallback',async()=>{
   for(const [name,[,args]]of Object.entries(readers)){for(const bad of ['lost','metrics','writes','failed','short','shape']){mode=bad;reset();await assert.rejects(inside(()=>r.current[name](...args)),name+' '+bad);assert.equal(calls,1,name+' '+bad+' is not retried');assert.equal(f.pgCalls,0);}mode=null;
    reset();await assert.rejects(inside(()=>r.withQueryAbort(AbortSignal.abort(),()=>r.current[name](...args))));assert.equal(calls,0,name+' honours an aborted request before dispatch');}
   mode='lost';reset();await assert.rejects(inside(()=>render('ChannelsPage')),/Lost admin page reply/);assert.equal(calls,1);assert.equal(f.pgCalls,0);mode=null;
  });

  await t.test('large fixture: limits hold, every read is index-bounded and the queue stays exact',async()=>{
   const syllables=['ka','ga','na','zu','mi','re','to','ko','shi','ra','me','ru','ha','あ','か','さ','な','は','ま','ら','花','芽','月','姫','ミ','ナ'],word=n=>{let s='',x=(n*2654435761)>>>0;const len=2+x%4;for(let i=0;i<len;i++){x=(Math.imul(x,1103515245)+12345)>>>0;s+=syllables[(x>>>8)%syllables.length];}return s;};
   const C=260,S=5000,E=2000,K=8000,loading=performance.now(),statuses=['approved','approved','approved','pending','rejected'];
   await put('channel',Array.from({length:C},(_,i)=>channel(10000+i,'member-'+i,word(i)+' '+word(i+7),{aliases:i%3?[word(i+50),word(i+90)+' '+word(i)]:null,x_handle:i%4?'@'+word(i+30):null,review_status:statuses[i%5],is_active:i%11!==0,description:'説明 '.repeat(300)})));
   await put('channel_platform_link',Array.from({length:C},(_,i)=>link(12000+i,10000+i,'youtube','UCbig'+i,i%2?'@big'+i:null)).filter((_,i)=>i%7!==3));
   await put('stream',Array.from({length:S},(_,i)=>stream(20000+i,10000+i%C,{title:'Stream '+i+' '+word(i),status:['ended','ended','ended','live','scheduled'][i%5],is_hidden:i%13===0,description:'d'.repeat(600)})));
   await put('external_streamer',Array.from({length:E},(_,i)=>external(30000+i,word(i+400)+' '+i.toString(36),{display_name:i%4?word(i+400)+(i%3?' '+word(i+1):''):null,platform_handle:i%5?'h'+i.toString(36)+word(i):null,review_status:statuses[(i+2)%5],first_seen_stream_id:i%6?id(20000+i):null})));
   await put('stream_collaborator',Array.from({length:K},(_,i)=>{const kind=i%10;return collab(40000+i,20000+i%S,word(i%61+(i%2?400:0))+(i>=S?' 2':''),{confidence:(i%100)/100,review_status:kind<6?'approved':kind<9?'pending':'rejected',matched_channel_id:kind<3?id(10000+i%C):null,external_streamer_id:kind===3||kind===8?id(30000+i%E):null});}));
   await put('youtube_quota_usage',Array.from({length:120},(_,i)=>({usage_date:new Date(Date.UTC(2026,4,1)+Math.floor(i/3)*864e5).toISOString().slice(0,10),api_key_suffix:'big00'+i%3,units_used:i*7,calls_count:i*5})));
   await put('youtube_admission_day',Array.from({length:40},(_,i)=>({usage_date:new Date(Date.UTC(2026,4,1)+i*864e5).toISOString().slice(0,10),ordinary:i*100,status:i,search:i%4})));pools.clear();t.diagnostic(JSON.stringify({case:'large fixture rows loaded into both stores',channels:C,streams:S,externals:E,collaborators:K,ms:Math.round(performance.now()-loading)}));
   const N={channel:C+9,stream:S+4,external:E+7,collab:K+17};
   // The partial admin index must stay invisible to ordinary approved-collaborator lookups.
   for(const sql of ["SELECT id FROM public__stream_collaborator WHERE matched_channel_id=? AND review_status='approved'","SELECT id FROM public__stream_collaborator WHERE stream_id=? AND review_status='approved'","SELECT id FROM public__stream_collaborator WHERE review_status='approved' ORDER BY created_at DESC LIMIT 5"])assert.ok((await db.prepare('EXPLAIN QUERY PLAN '+sql).bind(...(sql.includes('?')?[id(1)]:[])).all()).results.every(p=>!p.detail.includes('app_admin_')),sql);
   const measure=async(label,name,args,bound,check)=>{const {native,source}=await run(name,...args),usage={case:label,calls,reads,writes,bytes,nativeMs,statements:log.map(v=>({rows:v.rows,read:v.read,sql:v.sql.slice(0,64)}))};
    // Every statement is planned once more against the same bindings to prove which index serves it.
    for(const v of log){const plan=(await db.prepare('EXPLAIN QUERY PLAN '+v.sql).bind(...v.args).all()).results.map(p=>p.detail);usage.statements[log.indexOf(v)].plan=plan.filter(p=>/^(SCAN|SEARCH)/.test(p));
     for(const p of plan)if(/^SCAN (?!.*USING (COVERING )?INDEX)/.test(p))assert.ok(allowedScans.some(a=>a.test(p)&&a.sql.test(v.sql)),label+' unindexed scan: '+p);}
    t.diagnostic(JSON.stringify(usage));await check(native,source);assert.ok(reads<=bound,label+' read '+reads+' rows, bound '+bound);assert.ok(bytes<=4194304);return native;};
   // Whole-set reads the source itself performs: the external name catalogue, the collaborator badge counts and
   // derived row sets; nothing else may scan a table without an index.
   const allowedScans=[{test:p=>/^SCAN e$/.test(p),sql:/FROM public__external_streamer e WHERE EXISTS/},{test:p=>/^SCAN public__stream_collaborator$/.test(p),sql:/_open FROM public__stream_collaborator NOT INDEXED$/},{test:p=>/^SCAN c$/.test(p),sql:/public__youtube_quota_report/},{test:p=>/^SCAN (\(subquery-\d+\)|top|public__youtube_quota_report)$/.test(p),sql:/./}];
   await measure('overview counts','adminOverviewCounts',[],N.channel+N.stream+8,(n,s)=>{for(const key of ['channelCounts','streamCounts'])assert.deepEqual(byStatus(n[key]),byStatus(s[key]));});
   await measure('channels page','adminChannelRows',[],800,(n,s)=>{assert.equal(n.length,200);sameOrder(n,s,v=>v.createdAt.getTime(),'large channels');});
   await measure('streams page','adminStreamRows',[],400,(n,s)=>{assert.equal(n.length,100);assert.deepEqual(n,s);});
   for(const status of ['pending','approved','rejected','all'])await measure('external streamers '+status,'adminExternalStreamers',[status],N.external+(status==='all'?3000:1500),(n,s)=>{assert.equal(n.rows.length,200);assert.deepEqual(n.rows,s.rows);assert.deepEqual(byStatus(n.counts),byStatus(s.counts));assert.ok(log[0].read<=(status==='all'?3000:1500),'row statement read '+log[0].read);assert.equal(log[1].read,N.external,'counts are one covering index pass');});
   await measure('quota report','adminQuotaReport',[TODAY],64,(n,s)=>{assert.deepEqual([...n.todayRows],[...s.todayRows]);assert.deepEqual([...n.trend],[...s.trend]);});
   await measure('quota report, busy window','adminQuotaReport',['2026-05-20'],400,(n,s)=>{assert.equal(n.trend.length,34);assert.deepEqual([...n.todayRows].map(v=>v.unitsUsed),[...s.todayRows].map(v=>v.unitsUsed));assert.deepEqual([...n.trend],[...s.trend]);});
   for(const status of ['pending','approved','rejected']){const native=await measure('collaborator queue '+status,'adminCollaboratorQueue',[status],N.collab+N.external+N.channel+2000,async(n,s)=>{assert.equal(n.rows.length,200);const ties=await queue(n,s,'large '+status);t.diagnostic(JSON.stringify({case:'collaborator queue '+status+' candidate ties resolved differently from the source',rows:ties,of:200}));});
    const queueRead=log.find(v=>/ORDER BY sc\.created_at DESC/.test(v.sql));assert.ok(queueRead.read<=1500,'queue statement read '+queueRead.read);assert.equal(log.at(-1).read,N.collab,'badge counts are one pass over the table');assert.ok(native.rows.some(v=>v.rosterCandidates.length===3)&&native.rows.some(v=>v.externalCandidates.length>0));}
  });
 }finally{await mf?.dispose();await pg?.close();delete globalThis.__adminPages;rmSync(dir,{recursive:true,force:true});}
});
