import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
// The frozen PostgreSQL implementations are the oracle; they are never edited.
const sources={
 queries:['web-collab-queries-source.ts','25ab8534bc26694cb39b8833e869a2889194cb6efdb86d43aa863d611c7924a7','apps/web/lib/collaborators'],
 refresh:['web-collab-refresh-query-source.ts','7ae410bd635881687c8cd7c4454b7ab1f16e16cb3f614f5d81c79bf3698a74ce','apps/web/lib/collaborators'],
 route:['web-collab-snapshot-route-source.ts','5680d24ec61ac0884d2381c05273b643b5a5cdee200343f8ab9b07d9bad2c731','apps/web/app/api/stream/[platform]/[videoId]/snapshot'],
};
for(const [file,hash]of Object.values(sources))assert.equal(createHash('sha256').update(readFileSync(root+'scripts/d1-migration/fixtures/'+file)).digest('hex'),hash,file);
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite');
const NOW='2026-09-29T12:00:00.000000Z',FAR='2026-09-30T00:00:00.000000Z';
const id=n=>'c0000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
const T=(hms,micro='000000')=>`2026-09-29T${hms}.${micro}Z`;
const tables=['channel','channel_platform_link','stream','stream_classification','stream_event','stream_event_stream','external_streamer','external_stream','external_streamer_live_state','stream_collaborator'];
const envKeys=['EXTERNAL_LIVE_PAGES_ENABLED','WATCH_COLLAB_REFRESH_ENABLED','WEB_QUOTA_SAVINGS_ENABLED','WEB_PUBLIC_READ_CACHE_ENABLED','YOUTUBE_API_KEYS','YOUTUBE_API_KEY','NEXT_PHASE'];

test('collaborator readers and the watch snapshot preserve the PostgreSQL source on local workerd',{timeout:600000},async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-web-collab-'),savedFetch=globalThis.fetch,savedEnv=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
 let pg,mf,calls=0,lookups=0,reads=0,writes=0,bytes=0,statements=0,mutate=null,plans=null;
 for(const k of envKeys)delete process.env[k];
 process.env.EXTERNAL_LIVE_PAGES_ENABLED='0';process.env.WATCH_COLLAB_REFRESH_ENABLED='0';process.env.WEB_QUOTA_SAVINGS_ENABLED='0';process.env.WEB_PUBLIC_READ_CACHE_ENABLED='0';
 const f=globalThis.__webCollab={pg:null,pgCalls:0,caches:[]};
 try{
  globalThis.fetch=async()=>{throw Error('Unadmitted provider request')};
  const bundled=await tools('esbuild').build({stdin:{resolveDir:root,contents:`
    export * as current from './apps/web/lib/collaborators/queries.ts';
    export * as currentRefresh from './apps/web/lib/collaborators/refresh-query.ts';
    export * as currentRoute from './apps/web/app/api/stream/[platform]/[videoId]/snapshot/route.ts';
    export * as original from 'source:queries';
    export * as originalRefresh from 'source:refresh';
    export * as originalRoute from 'source:route';
    export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';
    export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';
    export {withQueryAbort} from './packages/db/src/query-abort.ts';
    export {invalidatePublicReads} from './apps/web/lib/cache/public-read-cache.ts';`},
   bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'apps/web/node_modules'],tsconfig:root+'apps/web/tsconfig.json',
   banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},
   plugins:[{name:'offline',setup(b){
    b.onResolve({filter:/^next\/server$/},()=>({path:web.resolve('next/server'),external:true}));
    b.onResolve({filter:/^source:/},a=>({path:a.path.slice(7),namespace:'source'}));
    // The frozen refresh reader must call the frozen chip query, not the ported one.
    b.onResolve({filter:/^\.\/queries$/,namespace:'source'},()=>({path:'queries',namespace:'source'}));
    b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(root+'scripts/d1-migration/fixtures/'+sources[a.path][0],'utf8'),loader:'ts',resolveDir:root+sources[a.path][2]}));
    const aliases={'@tsukimi/db':'db','@/lib/cached-query':'cache',postgres:'pg'};
    b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({
     db:`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';
      export function getDb(){assertPostgresStorageAllowed();const f=globalThis.__webCollab;f.pgCalls++;if(!f.pg)throw Error('Forbidden PostgreSQL fallback');return f.pg}`,
     cache:'export function cachedQuery(fn,key,options){globalThis.__webCollab.caches.push({key,options});return fn}',
     pg:'export default function(){throw Error("Forbidden PostgreSQL connection")}'})[a.path]}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',bundled.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));

  // PostgreSQL oracle (PGlite) with a fixed clock.
  pg=new PGlite();await pg.exec(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql AS $$SELECT '${NOW}'::timestamptz$$;SET search_path=public,pg_catalog`);
  for(const en of catalog.enums)await pg.exec('CREATE TYPE '+q(en.name)+' AS ENUM('+en.labels.map(x=>"'"+x+"'").join(',')+')');
  const guard=readFileSync(root+'packages/db/migrations/0100_reject_wrong_kamito_account.sql','utf8'),begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  for(const name of tables){const table=catalog.tables.find(x=>x.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');for(const i of table.indexes??[])if(i.definition&&!/_pkey\b/.test(i.definition))await pg.exec(i.definition).catch(()=>{});}
  const account=readFileSync(root+'packages/db/migrations/0080_external_live_destinations.sql','utf8'),accountStart=account.indexOf('CREATE OR REPLACE FUNCTION public.external_live_accounts');await pg.exec(account.slice(accountStart,account.indexOf('$fn$;',accountStart)+5));
  const pgDb=drizzle(pg),db=new Proxy(pgDb,{get(target,key){if(key==='execute')return async query=>(await target.execute(query)).rows;return Reflect.get(target,key,target);}});

  // Local workerd D1 with the generated schema and the same fixed clock.
  const fixed=sql=>sql.replaceAll("'now'","'"+NOW+"'");
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-collab',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'web-collab-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(fixed(s.sql)).run();
  const raw=new WeakMap(),wrap=(statement,sql,params=[])=>{const w={bind:(...v)=>wrap(statement.bind(...v),sql,v)};raw.set(w,{statement,sql,params});return w;};
  // The already-ported roster lookup (Source C tokens) is metered apart from this slice's reads.
  const binding={prepare:sql=>wrap(d1.prepare(fixed(sql)),fixed(sql)),batch:async ss=>{
   if(ss.some(s=>raw.get(s).sql.includes('c.aliases'))){lookups++;return d1.batch(ss.map(s=>raw.get(s).statement));}
   calls++;statements+=ss.length;const rows=await d1.batch(ss.map(s=>raw.get(s).statement));
   for(let i=0;i<rows.length;i++){const row=rows[i],{sql,params}=raw.get(ss[i]);reads+=row.meta.rows_read;writes+=row.meta.rows_written;
    if(process.env.WEB_COLLAB_PLANS)console.error(JSON.stringify({reads:row.meta.rows_read,sql:sql.replace(/\s+/g,' ').slice(0,90),plan:(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(p=>p.id+'<'+p.parent+' '+p.detail)},null,1));
    if(plans)plans.push({reads:row.meta.rows_read,plan:(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(p=>p.detail)});
    if(row.meta.rows_read>3000)t.diagnostic(JSON.stringify({expensiveSql:sql.slice(0,400),reads:row.meta.rows_read,plan:(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(p=>p.detail)}));}
   bytes+=Buffer.byteLength(JSON.stringify(rows));return mutate?mutate(rows):rows;}};
  const options={binding,namespace:'web-collab-fixture',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:10000};
  const native=fn=>r.withNativeWebStorage(options,fn),source=async fn=>{f.pg=db;try{return await fn();}finally{f.pg=null;}};
  const resetMeter=()=>{calls=lookups=reads=writes=bytes=statements=0;f.pgCalls=0;mutate=null;};

  // Identical rows go to both databases.
  const d1Value=(table,k,v)=>{const c=table.columns.find(c=>c.name===k);return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;};
  const put=async(name,rows)=>{const table=catalog.tables.find(x=>x.name===name);for(const row of rows){const keys=Object.keys(row);
   await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));
   await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>d1Value(table,k,row[k]))).run();}};
  const set=async(name,values,where,params=[])=>{const table=catalog.tables.find(x=>x.name===name),keys=Object.keys(values),n=keys.length;
   const pgWhere=where.replace(/\$(\d+)/g,(_,i)=>'$'+(Number(i)+n)),d1Where=where.replace(/\$(\d+)/g,(_,i)=>'?'+(Number(i)+n));
   await pg.query('UPDATE '+name+' SET '+keys.map((k,i)=>q(k)+'=$'+(i+1)).join(',')+' WHERE '+pgWhere,[...keys.map(k=>values[k]),...params]);
   await d1.prepare('UPDATE public__'+name+' SET '+keys.map((k,i)=>q(k)+'=?'+(i+1)).join(',')+' WHERE '+d1Where).bind(...keys.map(k=>d1Value(table,k,values[k])),...params).run();};
  const del=async(name,where,params=[])=>{await pg.query('DELETE FROM '+name+' WHERE '+where,params);await d1.prepare('DELETE FROM public__'+name+' WHERE '+where.replace(/\$(\d+)/g,'?$1')).bind(...params).run();};
  const reset=async()=>{r.invalidatePublicReads();for(const name of [...tables].reverse())await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('TRUNCATE '+tables.join(','));resetMeter();};
  const flag=(name,value)=>{process.env[name]=value;};

  const created=n=>T('08:'+String(Math.floor((n%3600)/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0'));
  const channel=(n,slug,display_name,extra={})=>({id:id(n),slug,display_name,primary_platform:'youtube',is_active:true,review_status:'approved',aliases:[],avatar_url:n%2?`https://img.test/c${n}.png`:null,...extra});
  const stream=(n,ch,extra={})=>({id:id(n),channel_id:id(ch),platform:'youtube',platform_video_id:'video-'+n,title:'Stream '+n,description:null,status:'live',scheduled_start_at:null,actual_start_at:T('11:10:00'),actual_end_at:null,thumbnail_url:null,concurrent_viewers:null,is_hidden:false,has_archive:true,created_at:created(n),updated_at:T('11:55:00'),...extra});
  const collab=(n,host,extra={})=>({id:id(n),stream_id:id(host),raw_name:'name-'+n,matched_channel_id:null,external_streamer_id:null,confidence:0.5,review_status:'approved',created_at:T('10:'+String(Math.floor((n%3600)/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0')),...extra});
  const person=(n,extra={})=>({id:id(n),raw_name:'person-'+n,display_name:'Person '+n,platform:'youtube',platform_channel_id:'UCperson'+n,platform_handle:null,channel_url:null,avatar_url:null,review_status:'approved',created_at:created(n),...extra});
  const broadcast=(n,who,extra={})=>({id:id(n),external_streamer_id:id(who),platform:'youtube',platform_video_id:'ext-'+n,title:null,thumbnail_url:null,status:'live',scheduled_start_at:null,actual_start_at:null,actual_end_at:null,expires_at:FAR,last_polled_at:null,created_at:created(n),updated_at:T('11:40:00'),...extra});

  const seed=async()=>{
   await put('channel',[
    channel(1,'host','Host ホスト'),channel(2,'member-2','Member 二'),channel(3,'member-3','Member 三'),channel(4,'member-4','Member 四'),channel(5,'member-5','Member 五'),
    channel(6,'member-6','Inactive 六',{is_active:false}),channel(7,'member-7','Pending 七',{review_status:'pending'}),channel(8,'vspo-official','Official'),
    channel(9,'member-9','Hidden 九'),channel(10,'member-10','Rejected 十'),channel(11,'member-11','Far 十一'),channel(12,'member-12','Inferred 十二'),
    channel(13,'member-13','Dup 十三'),channel(14,'member-14','Solo 十四'),
   ]);
   await put('channel_platform_link',[
    {id:id(1001),channel_id:id(2),platform:'youtube',platform_channel_id:'UC2a',platform_handle:'zeta-2'},
    {id:id(1002),channel_id:id(2),platform:'youtube',platform_channel_id:'UC2b',platform_handle:'alpha-2'},
    {id:id(1003),channel_id:id(2),platform:'twitch',platform_channel_id:'tw2',platform_handle:'a-twitch-2'},
    {id:id(1004),channel_id:id(3),platform:'youtube',platform_channel_id:'UC3',platform_handle:null},
    {id:id(1005),channel_id:id(4),platform:'youtube',platform_channel_id:'UC4',platform_handle:'member-4-yt'},
   ]);
   await put('stream',[
    stream(101,1,{platform_video_id:'host-video',title:'ホスト collab with member-12 「歌枠」',description:'ordinary text',scheduled_start_at:T('11:00:00'),actual_start_at:T('11:00:00','500000'),concurrent_viewers:1234,thumbnail_url:'https://img.test/host.jpg',updated_at:T('11:59:30','123456')}),
    stream(102,2,{actual_start_at:T('11:10:00'),title:'二 POV '+'長'.repeat(140),thumbnail_url:'https://img.test/102.jpg',concurrent_viewers:77}),
    stream(202,2,{actual_start_at:T('11:00:00','600000')}),
    stream(103,3,{status:'scheduled',actual_start_at:null,scheduled_start_at:T('13:00:00')}),
    stream(203,3,{status:'ended',actual_start_at:T('10:59:00'),actual_end_at:T('11:20:00')}),
    stream(104,4,{actual_start_at:T('11:05:00'),concurrent_viewers:5}),
    stream(105,5,{status:'ended',actual_start_at:T('09:00:00'),actual_end_at:T('11:30:00')}),
    stream(106,6,{}),stream(107,7,{}),stream(108,8,{}),stream(109,9,{is_hidden:true}),
    stream(111,11,{status:'ended',actual_start_at:T('04:00:00'),actual_end_at:T('05:00:00')}),
    stream(112,12,{actual_start_at:T('11:20:00')}),stream(113,13,{platform:'twitch',actual_start_at:T('11:30:00')}),
    stream(114,14,{platform_video_id:'solo-video',title:'Solo',actual_start_at:T('11:15:00')}),
   ]);
   await put('stream_event',[{id:id(50),slug:'small-event',title:'Small event',detection_method:'collab_overlap'}]);
   // Six distinct channels including the hidden and organisation members: still collab-sized.
   await put('stream_event_stream',[101,102,104,105,108,109].map(n=>({event_id:id(50),stream_id:id(n)})));
   await put('external_streamer',[
    person(30,{raw_name:'guest30',display_name:'Guest 三十',platform_channel_id:'UCguest30',platform_handle:'guest30yt',secondary_platform:'twitch',secondary_channel_id:'12330',secondary_handle:'guest30tw',channel_url:'https://youtube.com/@guest30yt',avatar_url:'https://img.test/x30.png'}),
    person(31,{raw_name:'pending31',review_status:'pending'}),
    person(32,{raw_name:'handleonly32',display_name:null,platform:'twitch',platform_channel_id:null,platform_handle:'handle32'}),
    person(33,{raw_name:'rejected33',review_status:'rejected'}),
    person(34,{raw_name:'multi34',display_name:'Multi 34',platform_channel_id:'UCm34'}),
    person(35,{raw_name:'expired35',display_name:'Expired 35',platform_channel_id:'UCe35'}),
    person(36,{raw_name:'noplatform36',display_name:'No platform',platform:null,platform_channel_id:null}),
   ]);
   await put('external_stream',[
    broadcast(500,30,{platform:'twitch',platform_video_id:'ext30-live',status:'live',actual_start_at:T('11:00:00'),last_polled_at:T('11:50:00','123456'),title:'Guest live 配信',thumbnail_url:'https://img.test/e500.jpg'}),
    broadcast(501,30,{platform_video_id:'ext30-sched',status:'scheduled',scheduled_start_at:T('14:00:00')}),
    broadcast(510,34,{platform_video_id:'m34-late',status:'scheduled',scheduled_start_at:T('15:00:00')}),
    broadcast(511,34,{platform_video_id:'m34-soon',status:'scheduled',scheduled_start_at:T('13:00:00'),last_polled_at:T('11:20:00')}),
    broadcast(512,34,{platform_video_id:'m34-ended',status:'ended',actual_start_at:T('08:00:00'),actual_end_at:T('09:00:00')}),
    broadcast(513,34,{platform_video_id:'m34-unscheduled',status:'scheduled'}),
    broadcast(520,35,{platform_video_id:'e35-expired',status:'live',actual_start_at:T('10:00:00'),expires_at:NOW}),
   ]);
   await put('external_streamer_live_state',[
    {external_streamer_id:id(30),platform:'twitch',account_key:'12330',current_stream_id:id(500),state:'live',checked_at:T('11:50:00')},
    {external_streamer_id:id(34),platform:'youtube',account_key:'UCm34',current_stream_id:id(511),state:'offline',checked_at:T('11:55:00')},
   ]);
   await put('stream_collaborator',[
    collab(2000,101,{raw_name:'ふたり',matched_channel_id:id(2),confidence:0.95}),
    collab(2001,101,{raw_name:'さん',matched_channel_id:id(3),confidence:0.4,review_status:'pending'}),
    collab(2002,101,{raw_name:'よん',matched_channel_id:id(4),confidence:0.45,review_status:'pending'}),
    collab(2003,101,{raw_name:'ろく',matched_channel_id:id(6),confidence:0.9}),
    collab(2004,101,{raw_name:'なな',matched_channel_id:id(7),confidence:0.85}),
    collab(2005,101,{raw_name:'official',matched_channel_id:id(8),confidence:0.8}),
    collab(2006,101,{raw_name:'rejected',matched_channel_id:id(10),confidence:0.99,review_status:'rejected'}),
    collab(2007,101,{raw_name:'unmatched',confidence:0.98}),
    collab(2008,101,{raw_name:'じゅうさんA',matched_channel_id:id(13),confidence:0.7}),
    collab(2100,101,{raw_name:'GuestA',external_streamer_id:id(30),external_twitch_stream_id:id(500),confidence:0.6}),
    collab(2101,101,{raw_name:'GuestA-alt',external_streamer_id:id(30),confidence:0.65,review_status:'pending'}),
    collab(2102,101,{raw_name:'PendingGuest',external_streamer_id:id(31),confidence:0.97}),
    collab(2103,101,{raw_name:'handle32 さん',external_streamer_id:id(32),confidence:0.55}),
    collab(2104,101,{raw_name:'RejectedGuest',external_streamer_id:id(33),confidence:0.96}),
    collab(2105,101,{raw_name:'Multi',external_streamer_id:id(34),external_youtube_stream_id:id(511),confidence:0.35}),
    collab(2106,101,{raw_name:'Expired',external_streamer_id:id(35),confidence:0.3}),
    collab(2107,101,{raw_name:'NoPlatform',external_streamer_id:id(36),confidence:0.25}),
    // Another host: approved roster row equal to its own channel and one external.
    collab(2200,102,{raw_name:'self',matched_channel_id:id(2),confidence:0.9}),
    collab(2201,102,{raw_name:'host',matched_channel_id:id(1),confidence:0.9}),
    collab(2202,102,{raw_name:'GuestA',external_streamer_id:id(30),confidence:0.9}),
    collab(2203,102,{raw_name:'pending-three',matched_channel_id:id(3),confidence:0.9,review_status:'pending'}),
   ]);
   await put('stream_classification',[102,104,105].map(n=>({stream_id:id(n),stream_type:'gaming',confidence:0.9,model:'fixture',raw_json:{}})));
   resetMeter();
  };

  const both=async(run,check=true)=>{const expected=await source(()=>run(r.original,r.originalRefresh,r.originalRoute));resetMeter();const actual=await native(()=>run(r.current,r.currentRefresh,r.currentRoute));if(check)assert.deepEqual(actual,expected);assert.equal(f.pgCalls,0,'native scope must not touch PostgreSQL');assert.equal(writes,0);return {actual,expected};};
  const chips=async(host,opts)=>(await both(m=>m.getStreamCollaborators(host,opts))).actual;
  const measured=async(host,opts)=>(await both(async m=>{const read=[];const rows=await m.getStreamCollaborators(host,{...opts,onReadBytes:n=>read.push(n)});return {rows,read};})).actual;
  const briefs=async ids=>(await both(m=>m.getStreamCollaboratorBriefs(ids))).actual;
  const refresh=async host=>(await both(async(_,m)=>{const read=[];const snapshot=await m.loadCollabSnapshot(host,n=>read.push(n));return {snapshot,read};})).actual;
  const invoke=async(route,platform,videoId,signal)=>{const response=await route.GET(new Request('https://test.invalid/snapshot',{signal}),{params:Promise.resolve({platform,videoId})});return {status:response.status,headers:[...response.headers].sort(),body:await response.json()};};
  const snapshot=async(platform,videoId)=>(await both((_,__,route)=>invoke(route,platform,videoId))).actual;
  const label=c=>c.channel?.slug??c.external?.id.slice(-2)??c.rawName;

  await t.test('chip strip: LLM, external, event and inferred sources, dedupe and gates match in both flag modes',async()=>{
   await seed();
   for(const enabled of ['0','1']){
    flag('EXTERNAL_LIVE_PAGES_ENABLED',enabled);const result=await chips(id(101));
    // One batch carries chip rows, related POV rows and the host row; the roster lookup is the existing cached reader.
    assert.equal(calls,1);assert.equal(statements,3);assert.equal(lookups,1);
    const by=Object.fromEntries(result.map(c=>[label(c),c]));
    assert.deepEqual(by['member-2'].relatedStream,{platform:'youtube',platformVideoId:'video-102',status:'live'});assert.equal(by['member-2'].rawName,'ふたり');assert.equal(by['member-2'].reviewStatus,'approved');
    assert.equal(by['member-3'].reviewStatus,'pending');assert.equal(by['member-3'].relatedStream.platformVideoId,'video-103');
    assert.equal(by['member-4'].reviewStatus,'approved');assert.equal(by['member-5'].rawName,'Member 五');
    assert.equal(by['member-13'].rawName,'じゅうさんA');assert.equal(by['member-13'].reviewStatus,'approved');assert.equal(by['member-13'].relatedStream.platform,'twitch');
    for(const hidden of ['ろく','なな','official'])assert.equal(by[hidden].channel,null);
    assert.ok(by['member-12'].inferred);assert.ok(!('member-9'in by)&&!('member-10'in by)&&!('member-11'in by)&&!('unmatched'in by));
    assert.equal(by['30'].rawName,'GuestA');assert.equal(by['30'].external.activeStream.platformVideoId,'ext30-live');assert.equal(by['30'].external.activeStream.verifiedUntil,'2026-09-29T12:15:00.123Z');
    assert.equal(by['32'].external.displayName,'handle32 さん');assert.equal(by['34'].external.activeStream?.platformVideoId,enabled==='1'?undefined:'m34-soon');
    assert.equal(by['35'].external.activeStream,null);assert.ok(!('31'in by)&&!('33'in by));
    assert.equal(by['30'].external.permanentPlatform,enabled==='1'?'twitch':undefined);assert.equal(by['34'].external.permanentPlatform,enabled==='1'?'youtube':undefined);
    assert.equal(by['32'].external.permanentPlatform,enabled==='1'?'twitch':undefined);assert.equal('permanentPlatform'in by['36'].external,false);
    t.diagnostic(JSON.stringify({case:'watch chip strip',externalLive:enabled,calls,statements,reads,writes,bytes,chips:result.length}));
   }
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
   assert.deepEqual(await chips(id(999)),[]);assert.deepEqual((await chips(id(114))).map(label),[]);
   assert.deepEqual((await chips(id(102))).map(label).sort(),['30','host','member-2','member-3','member-4','member-5'].sort());
   await put('stream_classification',[{stream_id:id(101),stream_type:'gaming',confidence:0.9,model:'fixture',raw_json:{}}]);
   assert.ok(!(await chips(id(101))).some(c=>c.inferred));
   assert.equal((await both(m=>m.getStreamCollaborators('not-a-uuid',{persistedOnly:true}).then(()=>'resolved',()=>'rejected'))).actual,'rejected');
   await both(m=>m.getStreamCollaborators(id(101).toUpperCase()));
  });

  await t.test('event size counts hidden and unapproved channels; overlap and 6h bounds hold at microsecond precision',async()=>{
   await reset();await seed();
   // A seventh distinct channel (pending review, never shown) closes the gate for everyone.
   await put('stream_event_stream',[{event_id:id(50),stream_id:id(107)}]);
   let result=await chips(id(101));assert.ok(!result.some(c=>label(c)==='member-5'));assert.equal(result.find(c=>label(c)==='member-4').reviewStatus,'pending');
   await del('stream_event_stream','stream_id=$1',[id(107)]);
   // Same channel twice does not grow the distinct count.
   await put('stream_event_stream',[{event_id:id(50),stream_id:id(202)}]);assert.ok((await chips(id(101))).some(c=>label(c)==='member-5'));
   const member=async(values,expected)=>{await set('stream',values,'id=$1',[id(105)]);const out=await chips(id(101));assert.equal(out.some(c=>label(c)==='member-5'),expected,JSON.stringify(values));};
   // Default end is start + 6h: the host starts at 11:00:00.500000.
   await member({status:'live',actual_start_at:T('05:00:00','500000'),actual_end_at:null},false);
   await member({actual_start_at:T('05:00:00','500001'),actual_end_at:null},true);
   // Overlapping but started more than six hours apart.
   await member({actual_start_at:T('05:00:00','499999'),actual_end_at:T('11:30:00')},false);
   await member({actual_start_at:T('05:00:00','500000'),actual_end_at:T('11:30:00')},true);
   await member({actual_start_at:T('17:00:00','500000'),actual_end_at:null},false);
   // Ended exactly when the host started: no overlap.
   await member({actual_start_at:T('10:00:00'),actual_end_at:T('11:00:00','500000')},false);
   await member({actual_start_at:T('10:00:00'),actual_end_at:T('11:00:00','500001')},true);
   // Anchor falls back to the schedule, then to creation time.
   await member({status:'scheduled',actual_start_at:null,scheduled_start_at:T('12:30:00'),actual_end_at:null},true);
   await member({actual_start_at:null,scheduled_start_at:null,created_at:T('10:30:00')},true);
   await member({created_at:T('04:30:00')},false);
   // The host's own end bounds later starts.
   await set('stream',{status:'ended',actual_end_at:T('11:45:00')},'id=$1',[id(101)]);
   await member({status:'live',actual_start_at:T('11:45:00'),created_at:created(105)},false);
   await member({actual_start_at:T('11:44:59','999999')},true);
  });

  await t.test('related POV ranking: shared event, live, scheduled, nearest anchor, window bounds and hidden rows',async()=>{
   await reset();await seed();
   const related=async()=>Object.fromEntries((await chips(id(101))).filter(c=>c.channel).map(c=>[c.channel.slug,c.relatedStream?.platformVideoId??null]));
   assert.deepEqual(await related(),{'member-2':'video-102','member-3':'video-103','member-4':'video-104','member-5':'video-105','member-13':'video-113','member-12':null});
   await del('stream_event_stream','stream_id=$1',[id(102)]);assert.equal((await related())['member-2'],'video-202');
   await set('stream',{status:'ended',actual_end_at:T('11:40:00')},'id=$1',[id(202)]);assert.equal((await related())['member-2'],'video-102');
   await set('stream',{is_hidden:true},'id=$1',[id(102)]);assert.equal((await related())['member-2'],'video-202');
   await set('stream',{is_hidden:true},'id=$1',[id(202)]);assert.equal((await related())['member-2'],null);
   // Scheduled beats a nearer ended stream; two scheduled rows choose the nearest anchor.
   await put('stream',[stream(303,3,{status:'scheduled',actual_start_at:null,scheduled_start_at:T('12:00:00')})]);assert.equal((await related())['member-3'],'video-303');
   for(const [stamp,expected]of [[T('17:00:00','500000'),'video-303'],[T('17:00:00','500001'),'video-203'],[T('05:00:00','500000'),'video-303'],[T('05:00:00','499999'),'video-203']]){
    await del('stream','id=$1',[id(103)]);await set('stream',{scheduled_start_at:stamp},'id=$1',[id(303)]);assert.equal((await related())['member-3'],expected,stamp);}
   // Anchor from creation time when neither start is known.
   await set('stream',{scheduled_start_at:null,created_at:T('16:59:00')},'id=$1',[id(303)]);assert.equal((await related())['member-3'],'video-303');
   await set('stream',{created_at:T('17:30:00')},'id=$1',[id(303)]);assert.equal((await related())['member-3'],'video-203');
   // The host itself is never its own related stream.
   await put('stream_collaborator',[collab(2300,114,{raw_name:'solo-self',matched_channel_id:id(14)})]);assert.equal((await chips(id(114)))[0].relatedStream,null);
  });

  await t.test('external POV order, legacy expiry and current-broadcast evidence (account, state, link, age) match',async()=>{
   await reset();await seed();
   const active=async(host=id(101))=>Object.fromEntries((await chips(host)).filter(c=>c.external).map(c=>[c.external.id.slice(-2),[c.external.activeStream?.platformVideoId??null,c.external.activeStream?.liveVerified??null,c.external.permanentPlatform??null]]));
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
   assert.deepEqual(await active(),{30:['ext30-live',true,null],32:[null,null,null],34:['m34-soon',false,null],35:[null,null,null],36:[null,null,null]});
   // Live first, then the nearest schedule (unscheduled last), then the newest start.
   await put('external_stream',[broadcast(514,34,{platform_video_id:'m34-live-old',actual_start_at:T('10:00:00')})]);assert.equal((await active())[34][0],'m34-live-old');
   await put('external_stream',[broadcast(515,34,{platform_video_id:'m34-live-new',actual_start_at:T('11:30:00')})]);assert.equal((await active())[34][0],'m34-live-new');
   await del('external_stream','id IN ($1,$2,$3)',[id(514),id(515),id(511)]);assert.equal((await active())[34][0],'m34-late');
   await del('external_stream','id=$1',[id(510)]);assert.equal((await active())[34][0],'m34-unscheduled');
   // Legacy expiry and evidence age are strict at the microsecond.
   await set('external_stream',{expires_at:'2026-09-29T12:00:00.000001Z'},'id=$1',[id(520)]);assert.equal((await active())[35][0],'e35-expired');
   for(const [stamp,verified]of [[T('11:35:00'),false],[T('11:35:00','000001'),true],[null,false]]){await set('external_stream',{last_polled_at:stamp},'id=$1',[id(500)]);assert.equal((await active())[30][1],verified,String(stamp));}

   await reset();await seed();flag('EXTERNAL_LIVE_PAGES_ENABLED','1');
   assert.deepEqual(await active(),{30:['ext30-live',true,'twitch'],32:[null,null,'twitch'],34:[null,null,'youtube'],35:[null,null,'youtube'],36:[null,null,null]});
   const state=async(values,expected)=>{const before=(await pg.query('SELECT * FROM external_streamer_live_state WHERE external_streamer_id=$1 AND platform=$2',[id(30),'twitch'])).rows[0];
    await set('external_streamer_live_state',values,'external_streamer_id=$1 AND platform=$2',[id(30),'twitch']);assert.deepEqual((await active())[30],expected,JSON.stringify(values));
    const back=Object.fromEntries(Object.keys(values).map(k=>[k,before[k]instanceof Date?before[k].toISOString().replace(/\.(\d{3})Z$/,'.$1000Z'):before[k]]));await set('external_streamer_live_state',back,'external_streamer_id=$1 AND platform=$2',[id(30),'twitch']);};
   await state({checked_at:T('11:35:00')},[null,null,'twitch']);
   await state({checked_at:T('11:35:00','000001')},['ext30-live',true,'twitch']);
   await state({account_key:'wrong'},[null,null,'youtube']);
   await state({state:'offline'},[null,null,'twitch']);
   await state({state:'live',checked_at:null},[null,null,'youtube']);
   await state({current_stream_id:id(501)},['ext30-sched',false,'youtube']);
   // A rejected link row no longer vouches for the known platform.
   await set('external_streamer_live_state',{state:'offline'},'external_streamer_id=$1',[id(30)]);
   await set('stream_collaborator',{review_status:'rejected'},'id=$1',[id(2100)]);assert.deepEqual((await active())[30],[null,null,'youtube']);
   await set('stream_collaborator',{review_status:'approved',external_youtube_stream_id:id(501)},'id=$1',[id(2100)]);
   // Two known accounts: newest actual start, then creation, then the primary platform.
   await put('external_streamer_live_state',[{external_streamer_id:id(30),platform:'youtube',account_key:'UCguest30',current_stream_id:id(501),state:'offline',checked_at:T('11:58:00')}]);
   assert.equal((await active())[30][2],'twitch');
   await set('external_stream',{actual_start_at:T('11:30:00')},'id=$1',[id(501)]);assert.equal((await active())[30][2],'youtube');
   await set('external_stream',{actual_start_at:T('11:30:00'),created_at:created(501)},'id=$1',[id(500)]);assert.equal((await active())[30][2],'youtube');
   await set('external_stream',{created_at:T('09:59:59')},'id=$1',[id(500)]);assert.equal((await active())[30][2],'twitch');
   // Approval is part of the account: an unapproved person has no chip at all.
   await set('external_streamer',{review_status:'pending'},'id=$1',[id(32)]);assert.ok(!('32'in await active()));
   // Scheduled hosts use live evidence; ended hosts use the persisted link or detection plus expiry.
   await set('external_streamer_live_state',{state:'live'},'external_streamer_id=$1 AND platform=$2',[id(30),'twitch']);
   await set('stream',{status:'scheduled'},'id=$1',[id(101)]);assert.equal((await active())[30][0],'ext30-live');
   await set('stream',{status:'ended',actual_end_at:T('11:58:00')},'id=$1',[id(101)]);
   assert.deepEqual(await active(),{30:['ext30-live',true,null],34:['m34-soon',false,null],35:[null,null,null],36:[null,null,null]});
   await set('external_stream',{detected_via_stream_id:id(101)},'id=$1',[id(512)]);assert.equal((await active())[34][0],'m34-soon');
   await set('stream_collaborator',{external_youtube_stream_id:null},'id=$1',[id(2105)]);assert.equal((await active())[34][0],'m34-ended');
   await set('external_stream',{expires_at:NOW},'id=$1',[id(512)]);assert.equal((await active())[34][0],null);
   await set('external_stream',{expires_at:NOW},'id=$1',[id(500)]);assert.equal((await active())[30][0],'ext30-sched');
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
  });

  await t.test('persisted refresh read bounds fields by bytes, clamps the limit and reports identical row bytes',async()=>{
   await reset();await seed();
   for(const enabled of ['0','1']){flag('EXTERNAL_LIVE_PAGES_ENABLED',enabled);const out=await measured(id(101),{persistedOnly:true,limit:24});
    assert.equal(calls,1);assert.equal(statements,2);assert.equal(lookups,0);assert.ok(!out.rows.some(c=>c.inferred));assert.equal(out.read.length,1);assert.ok(out.read[0]>1000);
    t.diagnostic(JSON.stringify({case:'persisted refresh chips',externalLive:enabled,calls,reads,writes,bytes,chips:out.rows.length,reportedRowBytes:out.read[0]}));}
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
   for(const [limit,length]of [[0,1],[1,1],[2.7,2],[-5,1],[24,13],[25,13],[100,13]])assert.equal((await measured(id(101),{persistedOnly:true,limit})).rows.length,length,'limit '+limit);
   assert.equal((await measured(id(101),{limit:3})).rows.length,4,'three persisted chips plus the inferred one');
   assert.equal((await measured(id(101),{})).read.length,1);assert.equal((await chips(id(101),{persistedOnly:true})).length,13);
   // Multi-byte values: within the character count but over the byte bound.
   const wide=n=>'あ'.repeat(n);
   await set('channel',{avatar_url:'https://img.test/'+wide(166)},'id=$1',[id(2)]);await set('channel',{avatar_url:'https://img.test/'+'a'.repeat(495)},'id=$1',[id(13)]);
   await set('channel',{slug:'member-4-'+wide(83)},'id=$1',[id(4)]);await set('channel',{display_name:'い'.repeat(86)},'id=$1',[id(5)]);await set('channel',{display_name:'b'.repeat(256)},'id=$1',[id(3)]);
   await set('stream_collaborator',{raw_name:wide(86)},'id=$1',[id(2000)]);await set('stream_collaborator',{raw_name:'c'.repeat(256)},'id=$1',[id(2008)]);
   await set('external_streamer',{display_name:wide(86),channel_url:'https://x.test/'+wide(170),avatar_url:'https://x.test/'+wide(170)},'id=$1',[id(30)]);
   await set('external_streamer',{platform:'p'.repeat(33)},'id=$1',[id(36)]);await set('external_streamer',{platform:'q'.repeat(32),secondary_platform:null},'id=$1',[id(35)]);
   await set('external_stream',{platform_video_id:'v'.repeat(129)},'id=$1',[id(500)]);await set('external_stream',{platform_video_id:'w'.repeat(128)},'id=$1',[id(511)]);
   await set('stream',{platform_video_id:'x'.repeat(129)},'id=$1',[id(104)]);await set('stream',{platform_video_id:wide(42)+'yy'},'id=$1',[id(113)]);
   for(const opts of [{persistedOnly:true,limit:24},{persistedOnly:true},{}]){const out=await measured(id(101),opts),by=Object.fromEntries(out.rows.map(c=>[c.external?.id.slice(-2)??c.rawName,c]));
    if(opts.persistedOnly){assert.equal(by['Member 二'].channel.avatarUrl,null);assert.equal(by['30'].external.displayName,'GuestA');assert.equal(by['30'].external.channelUrl,null);assert.equal(by['30'].external.activeStream,null);
     assert.equal(by['36'].external.platform,null);assert.equal(by['35'].external.platform,'q'.repeat(32));assert.equal(by['34'].external.activeStream.platformVideoId,'w'.repeat(128));
     assert.equal(by['よん'].channel,null);assert.equal(by[''].channel,null);assert.equal(by['c'.repeat(256)].channel.avatarUrl.length,512);assert.equal(by['c'.repeat(256)].relatedStream.platformVideoId,wide(42)+'yy');assert.equal(by['さん'].channel.displayName,'b'.repeat(256));}
    else{assert.equal(by[wide(86)].channel.avatarUrl,'https://img.test/'+wide(166));assert.equal(by['30'].external.activeStream.platformVideoId,'v'.repeat(129));assert.equal(by['よん'].relatedStream.platformVideoId,'x'.repeat(129));}}
  });

  await t.test('card briefs: approved LLM rows, collab-sized co-broadcasts, approved externals and unclassified inference',async()=>{
   await reset();await seed();
   const names=(map,host)=>(map.get(id(host))??[]).map(b=>b.displayName);
   const all=await briefs([id(105),id(101),id(102),id(103),id(104),id(114),id(999),id(101)]);
   // One batch carries partner rows and unclassified hosts; the roster lookup runs only for the latter.
   assert.equal(calls,1);assert.equal(statements,2);assert.equal(lookups,1);
   assert.deepEqual(names(all,101).sort(),['Dup 十三','Guest 三十','handleonly32','Multi 34','Expired 35','No platform','Member 二','Member 四','Member 五','Inferred 十二'].sort());
   assert.deepEqual(names(all,102).sort(),['Host ホスト','Member 四','Member 五','Guest 三十'].sort());
   assert.deepEqual(all.get(id(101)).find(b=>b.kind==='external'&&b.id===id(32)),{kind:'external',id:id(32),displayName:'handleonly32',avatarUrl:null});
   assert.ok(!all.has(id(999)));assert.deepEqual(all.get(id(114)),[]);assert.deepEqual(all.get(id(103)),[]);assert.deepEqual(names(all,104).sort(),['Host ホスト','Member 二','Member 五'].sort());
   t.diagnostic(JSON.stringify({case:'card briefs for 7 hosts',calls,statements,reads,writes,bytes,hosts:all.size}));
   assert.equal((await briefs([])).size,0);assert.equal(calls,0);assert.equal((await briefs(['',''])).size,0);assert.equal(calls,0);
   await both(m=>m.getStreamCollaboratorBriefs([id(101),'not-a-uuid']).then(()=>'resolved',()=>'rejected'));
   // Unclassified hosts carry title and description for the plain-scope fallback only.
   await set('stream',{title:'solo with member-3 and vspo-official',description:'説明 '+'長'.repeat(3000)},'id=$1',[id(114)]);assert.deepEqual(names(await briefs([id(114)]),114),['Member 三']);
   await put('stream_classification',[101,114].map(n=>({stream_id:id(n),stream_type:'gaming',confidence:0.9,model:'fixture',raw_json:{}})));
   const classified=await briefs([id(101),id(114)]);assert.ok(!names(classified,101).includes('Inferred 十二'));assert.ok(!classified.has(id(114)));
   // The size gate counts the unapproved seventh channel; approved LLM rows remain.
   await put('stream_event_stream',[{event_id:id(50),stream_id:id(107)}]);assert.deepEqual(names(await briefs([id(101),id(104)]),104),[]);
   assert.ok(!names(await briefs([id(101)]),101).includes('Member 五'));await del('stream_event_stream','stream_id=$1',[id(107)]);
   // Co-broadcast gate: a member that ended before the host began is not a partner.
   await set('stream',{actual_start_at:T('10:00:00'),actual_end_at:T('11:00:00','500000')},'id=$1',[id(105)]);assert.ok(!names(await briefs([id(101)]),101).includes('Member 五'));
   await set('stream',{actual_end_at:T('11:00:00','500001')},'id=$1',[id(105)]);assert.ok(names(await briefs([id(101)]),101).includes('Member 五'));
   const cached=f.caches.filter(c=>c.key[0]==='stream-collaborator-briefs');assert.equal(cached.length,2);
   for(const c of cached)assert.deepEqual(c,{key:['stream-collaborator-briefs','v2'],options:{revalidate:15,tags:['streams']}});
  });

  await t.test('collaborator refresh snapshot: bounded host, chips and live candidates match with identical byte accounting',async()=>{
   await reset();await seed();
   for(const enabled of ['0','1']){flag('EXTERNAL_LIVE_PAGES_ENABLED',enabled);const out=await refresh(id(101));
    assert.equal(calls,3);assert.equal(statements,4);assert.equal(lookups,0);assert.equal(out.read.length,3);
    assert.deepEqual(out.snapshot.live.map(l=>[l.kind,l.channelDisplayName]),[['roster','Dup 十三'],['roster','Member 二'],['roster','Member 四'],['external','Guest 三十']]);
    const two=out.snapshot.live[1].candidate;assert.equal(two.channel.platformHandle,'alpha-2');assert.equal([...two.title].length,128);assert.equal(out.snapshot.live[0].candidate.channel.platformHandle,null);
    assert.deepEqual(out.snapshot.external.map(e=>[e.platformVideoId,e.channelHandle,e.externalStreamerId]),[['ext30-live','guest30tw',enabled==='1'?id(30):undefined]]);
    t.diagnostic(JSON.stringify({case:'collaborator refresh snapshot',externalLive:enabled,calls,statements,reads,writes,bytes,reportedRowBytes:out.read}));}
   // Evidence that is no longer current removes the external tile but keeps the chip.
   await set('external_streamer_live_state',{state:'offline'},'external_streamer_id=$1',[id(30)]);assert.deepEqual((await refresh(id(101))).snapshot.external,[]);
   await set('external_streamer_live_state',{state:'live'},'external_streamer_id=$1',[id(30)]);
   await set('stream_collaborator',{external_twitch_stream_id:null},'id=$1',[id(2100)]);assert.deepEqual((await refresh(id(101))).snapshot.external,[]);
   await set('stream_collaborator',{external_twitch_stream_id:id(500)},'id=$1',[id(2100)]);assert.equal((await refresh(id(101))).snapshot.external.length,1);
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
   // A roster stream with the same video suppresses the external tile even when hidden.
   await put('stream',[stream(900,9,{platform:'twitch',platform_video_id:'ext30-live',status:'ended',is_hidden:true})]);assert.deepEqual((await refresh(id(101))).snapshot.external,[]);await del('stream','id=$1',[id(900)]);
   await set('external_stream',{expires_at:NOW},'id=$1',[id(500)]);assert.deepEqual((await refresh(id(101))).snapshot.external,[]);await set('external_stream',{expires_at:FAR},'id=$1',[id(500)]);
   // Byte-bounded candidate fields.
   await set('stream',{thumbnail_url:'https://img.test/'+'あ'.repeat(166)},'id=$1',[id(102)]);await set('channel_platform_link',{platform_handle:'h'.repeat(129)},'id=$1',[id(1002)]);
   await set('channel',{display_name:'四'.repeat(70)},'id=$1',[id(4)]);await set('external_stream',{thumbnail_url:'https://img.test/'+'あ'.repeat(166),title:'外'.repeat(200)},'id=$1',[id(500)]);
   await set('external_streamer',{secondary_handle:'s'.repeat(129),display_name:null,raw_name:'生'.repeat(70)},'id=$1',[id(30)]);
   let out=(await refresh(id(101))).snapshot;assert.equal(out.live.find(l=>l.kind==='roster'&&l.candidate.channel.slug==='member-2').candidate.channel.platformHandle,'zeta-2');
   assert.equal(out.live.find(l=>l.kind==='roster'&&l.candidate.channel.slug==='member-2').candidate.thumbnailUrl,null);assert.equal(out.external[0].channelHandle,null);assert.equal([...out.external[0].displayName].length,64);assert.equal([...out.external[0].title].length,128);
   // More than eight candidates: roster first, then display name in source byte order, then stream id.
   const extra=[['Zeta',40],['alpha',41],['Ａ全角',42],['あいう',43],['Beta',44],['beta',45],['Same',46],['Same',47],['_under',48],['gamma',49],['Delta',52],['épsilon',53]];
   await put('channel',extra.map(([name,n])=>channel(n,'extra-'+n,name)));await put('stream',extra.map(([,n])=>stream(400+n,n,{actual_start_at:T('11:10:00')})));
   await put('stream_collaborator',extra.map(([,n],i)=>collab(2400+n,101,{matched_channel_id:id(n),confidence:0.99-i/1000})));
   await put('external_streamer',[person(60,{display_name:'Another guest'})]);await put('external_stream',[broadcast(560,60,{actual_start_at:T('11:00:00')})]);await put('stream_collaborator',[collab(2460,101,{external_streamer_id:id(60),confidence:0.2})]);
   out=(await refresh(id(101))).snapshot;assert.equal(out.live.length,8);assert.ok(out.live.every(l=>l.kind==='roster'));assert.equal(out.chips.length,24);
   // Host states.
   await set('stream',{status:'scheduled'},'id=$1',[id(101)]);assert.deepEqual((await refresh(id(101))).snapshot.live,[]);assert.equal(calls,2);
   await set('stream',{status:'ended'},'id=$1',[id(101)]);assert.equal((await refresh(id(101))).snapshot.status,'ended');
   await set('stream',{is_hidden:true},'id=$1',[id(101)]);assert.equal((await refresh(id(101))).snapshot,null);assert.equal(calls,1);
   await set('stream',{is_hidden:false,platform:'twitch',platform_video_id:'schedule:abc'},'id=$1',[id(101)]);assert.equal((await refresh(id(101))).snapshot,null);
   await set('stream',{platform_video_id:'Schedule:abc',status:'live'},'id=$1',[id(101)]);assert.equal((await refresh(id(101))).snapshot.status,'live');
   await set('channel',{is_active:false},'id=$1',[id(1)]);assert.equal((await refresh(id(101))).snapshot,null);
   await set('channel',{is_active:true,review_status:'rejected'},'id=$1',[id(1)]);assert.equal((await refresh(id(101))).snapshot,null);
   assert.equal((await refresh(id(999))).snapshot,null);
   assert.deepEqual((await refresh(id(114))).snapshot,{streamId:id(114),status:'live',isClassified:false,chips:[],live:[],external:[]});assert.equal(calls,2);
   await both((_,m)=>m.loadCollabSnapshot('not-a-uuid').then(()=>'resolved',()=>'rejected'));
  });

  // Staging #1333: an explicitly rejected mention row (a credit, an absence, a
  // mislinked name) no longer chips its person, names a chip, fills a card
  // brief or supplies a broadcast, while a pending or approved row still does.
  await t.test('rejected mention rows never chip, name, brief or supply a broadcast or live tile, in both flag modes',async()=>{
   await reset();await seed();
   const names=(map,host)=>(map.get(id(host))??[]).map(b=>b.displayName);
   await put('external_streamer',[person(37,{raw_name:'credit37',display_name:'Credit 37',platform_channel_id:'UCc37'})]);
   await put('external_stream',[broadcast(530,37,{platform_video_id:'c37-live',actual_start_at:T('11:00:00'),last_polled_at:T('11:50:00')})]);
   await put('external_streamer_live_state',[{external_streamer_id:id(37),platform:'youtube',account_key:'UCc37',current_stream_id:id(530),state:'live',checked_at:T('11:50:00')}]);
   // Person 37 has only a rejected mention: it links the live broadcast and outranks every row by confidence.
   await put('stream_collaborator',[collab(2109,101,{raw_name:'Credit37',external_streamer_id:id(37),external_youtube_stream_id:id(530),confidence:0.999,review_status:'rejected'})]);
   // Person 30 keeps a pending alias, but the row that names the chip and links its live broadcast is rejected.
   await set('stream_collaborator',{review_status:'rejected'},'id=$1',[id(2100)]);
   for(const enabled of ['0','1']){flag('EXTERNAL_LIVE_PAGES_ENABLED',enabled);
    const by=Object.fromEntries((await chips(id(101))).map(c=>[label(c),c]));
    assert.ok(!('37'in by),'a person with only a rejected mention has no chip');assert.equal(by['30'].rawName,'GuestA-alt','the rejected row no longer names the chip');
    assert.ok(!names(await briefs([id(101)]),101).includes('Credit 37'));assert.ok(names(await briefs([id(101)]),101).includes('Guest 三十'));
    const out=(await refresh(id(101))).snapshot;assert.ok(!out.chips.some(c=>c.external?.id===id(37)));
    assert.deepEqual(out.external.map(e=>e.platformVideoId),enabled==='1'?[]:['ext30-live'],'only a current link row supplies the live tile');
   }
   // An ended host: only a non-rejected link row (or detection) supplies the broadcast.
   flag('EXTERNAL_LIVE_PAGES_ENABLED','1');await set('stream',{status:'ended',actual_end_at:T('11:58:00')},'id=$1',[id(101)]);
   assert.equal((await chips(id(101))).find(c=>c.external?.id===id(30)).external.activeStream,null);
   await set('stream_collaborator',{review_status:'pending'},'id=$1',[id(2100)]);
   assert.equal((await chips(id(101))).find(c=>c.external?.id===id(30)).external.activeStream.platformVideoId,'ext30-live');
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
  });

  await t.test('watch snapshot route: validation, visibility, roster-over-external priority, dates and cache headers',async()=>{
   await reset();await seed();flag('WATCH_COLLAB_REFRESH_ENABLED','0');
   for(const [platform,videoId]of [['kick','host-video'],['youtube',''],['youtube','x'.repeat(129)],['youtube','absent']]){const out=await snapshot(platform,videoId);assert.ok([400,404].includes(out.status));}
   let out=await snapshot('youtube','host-video');assert.equal(calls,1);assert.equal(statements,1);
   assert.deepEqual(out.body,{status:'live',collaboratorRevision:null,concurrentViewers:1234,actualStartAt:'2026-09-29T11:00:00.500Z',actualEndAt:null,scheduledStartAt:'2026-09-29T11:00:00.000Z',title:'ホスト collab with member-12 「歌枠」',thumbnailUrl:'https://img.test/host.jpg',updatedAt:'2026-09-29T11:59:30.123Z'});
   assert.ok(out.headers.some(([k,v])=>k==='cache-control'&&v==='public, max-age=0, s-maxage=10, stale-while-revalidate=20'));
   t.diagnostic(JSON.stringify({case:'watch snapshot, revision off',calls,statements,reads,writes,bytes}));
   // Sub-millisecond digits are dropped exactly as the source Date conversion does.
   await set('stream',{actual_end_at:T('11:59:59','999999'),updated_at:T('11:59:59','000999')},'id=$1',[id(101)]);out=await snapshot('youtube','host-video');assert.equal(out.body.actualEndAt,'2026-09-29T11:59:59.999Z');
   out=await snapshot('twitch','ext30-live');assert.equal(out.body.status,'live');assert.equal(out.body.concurrentViewers,null);assert.equal(out.body.title,'Guest live 配信');
   out=await snapshot('youtube','ext30-sched');assert.equal(out.body.status,'scheduled');assert.equal(out.body.title,null);
   assert.equal((await snapshot('youtube','e35-expired')).status,404);
   await set('external_stream',{expires_at:'2026-09-29T12:00:00.000001Z'},'id=$1',[id(520)]);assert.equal((await snapshot('youtube','e35-expired')).status,200);
   await set('external_streamer',{review_status:'pending'},'id=$1',[id(35)]);assert.equal((await snapshot('youtube','e35-expired')).status,404);
   // The roster row wins when both tables know the video; an invisible roster row falls through.
   await put('stream',[stream(901,9,{platform:'twitch',platform_video_id:'ext30-live',title:'Roster copy',concurrent_viewers:9})]);assert.equal((await snapshot('twitch','ext30-live')).body.title,'Roster copy');
   await set('stream',{is_hidden:true},'id=$1',[id(901)]);assert.equal((await snapshot('twitch','ext30-live')).body.title,'Guest live 配信');
   await set('stream',{is_hidden:true},'id=$1',[id(101)]);assert.equal((await snapshot('youtube','host-video')).status,404);await set('stream',{is_hidden:false},'id=$1',[id(101)]);
   for(const values of [{is_active:false},{is_active:true,review_status:'pending'},{review_status:'approved'}]){await set('channel',values,'id=$1',[id(1)]);assert.equal((await snapshot('youtube','host-video')).status,values.review_status==='approved'?200:404);}
   await put('stream',[stream(902,2,{platform:'twitch',platform_video_id:'schedule:123'}),stream(903,2,{platform:'youtube',platform_video_id:'schedule:123'}),stream(904,2,{platform:'twitch',platform_video_id:'SCHEDULE:1'})]);
   assert.equal((await snapshot('twitch','schedule:123')).status,404);assert.equal((await snapshot('youtube','schedule:123')).status,200);assert.equal((await snapshot('twitch','SCHEDULE:1')).status,200);
  });

  await t.test('collaborator revision is the source MD5 for every projected relation and bound',async()=>{
   await reset();await seed();flag('WATCH_COLLAB_REFRESH_ENABLED','1');
   const revision=async(video='host-video')=>{const out=await snapshot('youtube',video);assert.match(out.body.collaboratorRevision,/^[a-f0-9]{32}$/);assert.equal(calls,1);assert.equal(statements,1);return out.body.collaboratorRevision;};
   const seen=new Set([await revision()]);t.diagnostic(JSON.stringify({case:'watch snapshot, revision on',calls,statements,reads,writes,bytes}));
   const changed=async label=>{const next=await revision();assert.ok(!seen.has(next),label+' must change the revision');seen.add(next);};
   assert.notEqual(await revision('solo-video'),[...seen][0]);
   assert.equal((await snapshot('twitch','ext30-live')).body.collaboratorRevision,null);
   await set('stream_collaborator',{raw_name:'He said "hi" \\ / \n\t\r\b\f\u0001\u001f\u007f é 日本 😀 </script>'},'id=$1',[id(2000)]);await changed('escaped raw name');
   await set('stream_collaborator',{review_status:'rejected'},'id=$1',[id(2001)]);await changed('review status');
   await set('external_streamer',{review_status:'rejected'},'id=$1',[id(31)]);await changed('external review');
   // Fractional seconds keep PostgreSQL's trimmed microsecond form.
   for(const micro of ['120000','000001','999999','100000','000000']){await set('external_stream',{actual_start_at:T('11:00:01',micro),scheduled_start_at:T('10:00:00',micro)},'id=$1',[id(500)]);await changed('external start .'+micro);}
   await set('external_stream',{expires_at:NOW},'id=$1',[id(501)]);await changed('expiry');await set('external_stream',{status:'ended'},'id=$1',[id(510)]);await changed('external status');
   // Only the eight newest external POVs and the eight leading roster POVs are hashed.
   await put('external_stream',Array.from({length:10},(_,i)=>broadcast(600+i,34,{platform_video_id:'many-'+i,status:i%2?'scheduled':'ended',scheduled_start_at:i%3?T('13:00:0'+i,'00'+i+'000'):null,created_at:T('09:3'+i+':00')})));await changed('ten more external POVs');
   await set('external_stream',{status:'live'},'id=$1',[id(512)]);assert.ok(seen.has(await revision()),'the ninth-newest POV is outside the hash');
   await put('stream',Array.from({length:10},(_,i)=>stream(700+i,2,{status:i%2?'scheduled':'live',actual_start_at:i%2?null:T('11:1'+i+':00','5'+i+'0000'),scheduled_start_at:i%3?T('12:00:00'):null,is_hidden:i===4})));await changed('ten more roster POVs');
   await set('stream',{is_hidden:true},'id=$1',[id(202)]);await changed('roster POV visibility');
   await set('stream',{title:'renamed',concurrent_viewers:1,updated_at:T('11:59:59')},'id=$1',[id(102)]);assert.ok(seen.has(await revision()),'titles, viewers and updated_at are not hashed');
   await set('stream',{status:'ended'},'id=$1',[id(104)]);await changed('event member status');await set('stream',{is_hidden:false},'id=$1',[id(109)]);await changed('event member visibility');
   await put('stream_event_stream',[{event_id:id(50),stream_id:id(114)}]);await changed('event membership');
   await put('stream_classification',[{stream_id:id(101),stream_type:'gaming',confidence:0.9,model:'fixture',raw_json:{}}]);await changed('classification');
   // Only the 24 earliest collaborator rows are hashed.
   await put('channel',Array.from({length:12},(_,i)=>channel(70+i,'late-'+i,'Late '+i)));await put('stream_collaborator',Array.from({length:12},(_,i)=>collab(2900+i,101,{matched_channel_id:id(70+i),created_at:T('10:59:'+String(10+i))})));await changed('rows up to the 24th');
   await set('stream_collaborator',{review_status:'pending'},'id=$1',[id(2911)]);assert.ok(seen.has(await revision()),'the 30th collaborator row is outside the hash');
   await del('stream_event_stream','stream_id=$1',[id(101)]);await changed('host leaves its event');
   await del('stream_collaborator','stream_id=$1',[id(101)]);await changed('no collaborators');
   // A 32-member event is still fully ordered by the source.
   await put('channel',[channel(90,'crowd','Crowd')]);await put('stream',Array.from({length:31},(_,i)=>stream(800+i,90,{status:i%2?'live':'ended',is_hidden:i%5===0})));
   await put('stream_event',[{id:id(51),slug:'crowd',title:'Crowd',detection_method:'hashtag'}]);await put('stream_event_stream',[101,...Array.from({length:31},(_,i)=>800+i)].map(n=>({event_id:id(51),stream_id:id(n)})));await changed('32-member event');
   // Beyond 32 members the source has no order; the native reader stays stable on its own.
   await put('stream',[stream(890,90,{})]);await put('stream_event_stream',[{event_id:id(51),stream_id:id(890)}]);
   const run=()=>native(()=>invoke(r.currentRoute,'youtube','host-video'));const first=(await run()).body.collaboratorRevision;assert.match(first,/^[a-f0-9]{32}$/);assert.equal((await run()).body.collaboratorRevision,first);
   const sourceRevision=(await source(()=>invoke(r.originalRoute,'youtube','host-video'))).body.collaboratorRevision;t.diagnostic(JSON.stringify({case:'33-member event revision (source order undefined)',equalToSource:sourceRevision===first}));
  });

  await t.test('source ties have no defined order: native output is the same set in one stable order',async()=>{
   await reset();await seed();
   await set('stream',{created_at:T('08:00:00')},'id IN ($1,$2)',[id(104),id(105)]);await del('stream_collaborator','id=$1',[id(2002)]);
   await set('stream_collaborator',{confidence:0.5,created_at:T('10:00:00')},'id IN ($1,$2,$3)',[id(2003),id(2004),id(2005)]);
   const canon=rows=>rows.map(c=>JSON.stringify(c)).sort();
   let {actual,expected}=await both(m=>m.getStreamCollaborators(id(101)),false);assert.deepEqual(canon(actual),canon(expected));
   assert.deepEqual(await native(()=>r.current.getStreamCollaborators(id(101))),actual);
   assert.deepEqual(actual.slice(0,3).map(label),['member-4','member-5','member-2']);
   // Two LLM names for one channel share a priority: the source keeps either, native the earliest.
   await put('stream_collaborator',[collab(2009,101,{raw_name:'じゅうさんB',matched_channel_id:id(13),confidence:0.75,review_status:'pending'}),collab(1999,101,{raw_name:'じゅうさんC',matched_channel_id:id(13),confidence:0.1,created_at:T('10:33:28')})]);
   ({actual,expected}=await both(m=>m.getStreamCollaborators(id(101),{persistedOnly:true}),false));const pick=rows=>rows.find(c=>c.channel?.slug==='member-13'),rest=rows=>canon(rows.filter(c=>c.channel?.slug!=='member-13'));
   assert.deepEqual(rest(actual),rest(expected));assert.ok(['じゅうさんA','じゅうさんB','じゅうさんC'].includes(pick(expected).rawName));assert.equal(pick(actual).rawName,'じゅうさんC');
   assert.deepEqual({...pick(actual),rawName:''},{...pick(expected),rawName:''});
   await set('channel',{display_name:'Same name'},'id IN ($1,$2)',[id(4),id(5)]);
   const cards=await both(m=>m.getStreamCollaboratorBriefs([id(101)]),false);const flat=map=>[...map].map(([k,v])=>[k,v.map(b=>JSON.stringify(b)).sort()]);
   assert.deepEqual(flat(cards.actual),flat(cards.expected));assert.deepEqual(await native(()=>r.current.getStreamCollaboratorBriefs([id(101)])),cards.actual);
  });

  await t.test('30000 unrelated streams, 6000 collaborators, a 3000-member event and 2000 foreign POVs do not widen reads',async()=>{
   await reset();await seed();
   await pg.query("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at,actual_end_at,has_archive,created_at)SELECT ('de000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('c0000000-0000-4000-8000-'||lpad(((n%14)+1)::text,12,'0'))::uuid,'youtube','bulk-'||n,'配信 '||n,repeat('x',2048),'ended','2025-01-01T00:00:00Z'::timestamptz+n*interval '17 minutes','2025-01-01T02:00:00Z'::timestamptz+n*interval '17 minutes',true,'2025-01-01T00:00:00Z'::timestamptz+n*interval '17 minutes' FROM generate_series(1,30000)n");
   await d1.prepare("WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<30000)INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at,actual_end_at,has_archive,created_at)SELECT 'de000000-0000-4000-8000-'||printf('%012d',n),'c0000000-0000-4000-8000-'||printf('%012d',(n%14)+1),'youtube','bulk-'||n,'配信 '||n,printf('%.*c',2048,'x'),'ended',strftime('%Y-%m-%dT%H:%M:%S','2025-01-01T00:00:00','+'||(n*17)||' minutes')||'.000000Z',strftime('%Y-%m-%dT%H:%M:%S','2025-01-01T02:00:00','+'||(n*17)||' minutes')||'.000000Z',1,strftime('%Y-%m-%dT%H:%M:%S','2025-01-01T00:00:00','+'||(n*17)||' minutes')||'.000000Z' FROM ns").run();
   await pg.query("INSERT INTO stream_collaborator(id,stream_id,raw_name,matched_channel_id,confidence,review_status)SELECT ('df000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('de000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk '||n,('c0000000-0000-4000-8000-'||lpad(((n%4)+2)::text,12,'0'))::uuid,0.9,'approved' FROM generate_series(1,6000)n");
   await d1.prepare("WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<6000)INSERT INTO public__stream_collaborator(id,stream_id,raw_name,matched_channel_id,confidence,review_status)SELECT 'df000000-0000-4000-8000-'||printf('%012d',n),'de000000-0000-4000-8000-'||printf('%012d',n),'bulk '||n,'c0000000-0000-4000-8000-'||printf('%012d',(n%4)+2),0.9,'approved' FROM ns").run();
   await put('stream_event',[{id:id(60),slug:'unrelated',title:'Unrelated',detection_method:'hashtag'}]);
   await pg.query("INSERT INTO stream_event_stream(event_id,stream_id)SELECT $1,id FROM stream WHERE platform_video_id LIKE 'bulk-%' AND right(platform_video_id,1)='7'",[id(60)]);
   await d1.prepare("INSERT INTO public__stream_event_stream(event_id,stream_id)SELECT ?,id FROM public__stream WHERE platform_video_id GLOB 'bulk-*7'").bind(id(60)).run();
   await pg.query("INSERT INTO stream_classification(stream_id,stream_type,confidence,model,raw_json)SELECT id,'gaming',0.9,'fixture','{}' FROM stream WHERE platform_video_id LIKE 'bulk-%'");
   await d1.prepare("INSERT INTO public__stream_classification(stream_id,stream_type,confidence,model,raw_json)SELECT id,'gaming',0.9,'fixture','{}' FROM public__stream WHERE platform_video_id GLOB 'bulk-*'").run();
   await put('external_streamer',Array.from({length:40},(_,i)=>person(3000+i,{})));
   await pg.query("INSERT INTO external_stream(id,external_streamer_id,platform,platform_video_id,status,expires_at)SELECT ('dd000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('c0000000-0000-4000-8000-'||lpad((3000+n%40)::text,12,'0'))::uuid,'youtube','foreign-'||n,'ended','2026-09-30T00:00:00Z' FROM generate_series(1,2000)n");
   await d1.prepare("WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<2000)INSERT INTO public__external_stream(id,external_streamer_id,platform,platform_video_id,status,expires_at)SELECT 'dd000000-0000-4000-8000-'||printf('%012d',n),'c0000000-0000-4000-8000-'||printf('%012d',3000+n%40),'youtube','foreign-'||n,'ended','2026-09-30T00:00:00.000000Z' FROM ns").run();
   const report=(name,limit,extra={})=>{assert.ok(reads<limit,name+' read '+reads+' rows');assert.equal(writes,0);assert.ok(bytes<65536,name+' returned '+bytes+' bytes');t.diagnostic(JSON.stringify({case:'large fixture: '+name,calls,statements,rowsRead:reads,rowsWritten:writes,resultBytes:bytes,...extra}));};
   for(const enabled of ['0','1']){flag('EXTERNAL_LIVE_PAGES_ENABLED',enabled);
    const strip=await chips(id(101));report('watch chip strip',600,{externalLive:enabled,chips:strip.length});
    const persisted=await measured(id(101),{persistedOnly:true,limit:24});report('persisted refresh chips',600,{externalLive:enabled,chips:persisted.rows.length});
    const snap=await refresh(id(101));report('collaborator refresh snapshot',700,{externalLive:enabled,live:snap.snapshot.live.length});
    // A solo stream costs a handful of rows: no window scan without a candidate channel.
    assert.deepEqual(await chips('de000000-0000-4000-8000-000000020000'),[]);report('watch chip strip, solo archive',20,{externalLive:enabled});}
   flag('EXTERNAL_LIVE_PAGES_ENABLED','0');
   const cards=await briefs([101,102,103,104,105,114].map(id));report('card briefs for 6 hosts',400,{hosts:cards.size});
   const history=await briefs(Array.from({length:150},(_,i)=>'de000000-0000-4000-8000-'+String(i+1).padStart(12,'0')));report('card briefs for 150 archive cards',3000,{hosts:history.size});assert.equal(history.size,150);
   flag('WATCH_COLLAB_REFRESH_ENABLED','0');await snapshot('youtube','host-video');report('watch snapshot per request, revision off',10);
   await snapshot('twitch','ext30-live');report('watch snapshot per request, external page',10);await snapshot('youtube','absent');report('watch snapshot per request, unknown video',10);
   flag('WATCH_COLLAB_REFRESH_ENABLED','1');await snapshot('youtube','host-video');report('watch snapshot per request, revision on',250);
   await snapshot('youtube','bulk-7');report('watch snapshot per request, host inside the 3000-member event',250);
   // Every statement is an index search; the only scans are bound lists and small materialized sets.
   plans=[];await native(()=>r.current.getStreamCollaborators(id(101)));await native(()=>r.currentRefresh.loadCollabSnapshot(id(101)));await native(()=>r.current.getStreamCollaboratorBriefs([id(101),id(102)]));await native(()=>invoke(r.currentRoute,'youtube','host-video'));
   const details=plans.flatMap(p=>p.plan);plans=null;assert.ok(details.length>20);
   // Only bound lists and this slice's own small derived sets may be scanned; every table access is a SEARCH.
   const derived=/^SCAN (\(subquery-\d+\)|ss|win|channels|f|hs|he|d|ev|mb|chip_rows|j VIRTUAL TABLE INDEX \d+:)$/;
   for(const detail of details){if(/^SCAN /.test(detail))assert.ok(derived.test(detail),'table scan in a native collaborator plan: '+detail);assert.ok(!/AUTOMATIC.*public__|SEARCH \w+ USING AUTOMATIC/.test(detail)||/^SEARCH (mb|ev|he|hs|channels|\(subquery-\d+\)) /.test(detail),'automatic index over a table: '+detail);}
   assert.ok(details.filter(d=>/^SEARCH .* USING (COVERING )?INDEX /.test(d)).length>40);
  });

  await t.test('opt-in 15s public cache serves the chip strip per native namespace; bounded refresh reads bypass it',async()=>{
   await reset();await seed();flag('WEB_QUOTA_SAVINGS_ENABLED','1');flag('WEB_PUBLIC_READ_CACHE_ENABLED','1');r.invalidatePublicReads();
   try{
    const expected=await source(()=>r.original.getStreamCollaborators(id(101)));resetMeter();
    assert.deepEqual(await native(()=>r.current.getStreamCollaborators(id(101))),expected);assert.equal(calls,1);
    assert.deepEqual(await native(()=>r.current.getStreamCollaborators(id(101))),expected);assert.equal(calls,1);
    await r.withNativeWebStorage({...options,namespace:'another'},()=>r.current.getStreamCollaborators(id(101)));assert.equal(calls,2);
    await native(()=>r.current.getStreamCollaborators(id(101),{persistedOnly:true,limit:24}));assert.equal(calls,3);await native(()=>r.current.getStreamCollaborators(id(101),{limit:2}));assert.equal(calls,4);
    assert.equal(f.pgCalls,0);
   }finally{flag('WEB_QUOTA_SAVINGS_ENABLED','0');flag('WEB_PUBLIC_READ_CACHE_ENABLED','0');r.invalidatePublicReads();}
  });

  await t.test('invalid, unknown, writing or oversized receipts and cancellation stop once without retry or fallback',async()=>{
   await reset();await seed();flag('WATCH_COLLAB_REFRESH_ENABLED','1');
   const corrupt=[()=>{throw Error('unknown outcome')},rows=>[{...rows[0],success:false},...rows.slice(1)],rows=>[{...rows[0],meta:{...rows[0].meta,rows_read:null}},...rows.slice(1)],rows=>[{...rows[0],meta:{...rows[0].meta,rows_written:1}},...rows.slice(1)],rows=>[{...rows[0],results:null},...rows.slice(1)],rows=>rows.slice(1),rows=>[...rows,rows[0]],rows=>[{...rows[0],results:[{pad:'x'.repeat(3*1024*1024)}]},...rows.slice(1)]];
   const readers={chips:()=>r.current.getStreamCollaborators(id(101)),persisted:()=>r.current.getStreamCollaborators(id(101),{persistedOnly:true,limit:24}),briefs:()=>r.current.getStreamCollaboratorBriefs([id(101)]),refresh:()=>r.currentRefresh.loadCollabSnapshot(id(101))};
   for(const [name,run]of Object.entries(readers))for(const bad of corrupt){resetMeter();mutate=bad;await assert.rejects(native(run),name);assert.equal(calls,1,name);assert.equal(f.pgCalls,0,name);}
   for(const bad of corrupt){resetMeter();mutate=bad;const out=await native(()=>invoke(r.currentRoute,'youtube','host-video'));assert.equal(out.status,503);assert.deepEqual(out.body,{error:'temporarily_unavailable'});assert.ok(out.headers.some(([k,v])=>k==='cache-control'&&v==='no-store'));assert.ok(out.headers.some(([k,v])=>k==='retry-after'&&v==='15'));assert.equal(calls,1);assert.equal(f.pgCalls,0);}
   // The second and third refresh reads fail the whole refresh too.
   for(const failAt of [2,3]){resetMeter();let seen=0;mutate=rows=>{if(++seen===failAt)throw Error('lost reply');return rows;};await assert.rejects(native(()=>r.currentRefresh.loadCollabSnapshot(id(101))));assert.equal(calls,failAt);assert.equal(f.pgCalls,0);}
   resetMeter();
   // The render-time strip starts the roster lookup first, exactly as the source does; its bounded variants cover dispatch.
   for(const [name,run]of Object.entries(readers).filter(([name])=>name!=='chips')){await assert.rejects(native(()=>r.withQueryAbort(AbortSignal.abort(),run)),name);assert.equal(calls,0,name);assert.equal(lookups,0,name);}
   const aborted=await both((_,__,route)=>invoke(route,'youtube','host-video',AbortSignal.abort()));assert.equal(aborted.actual.status,503);assert.equal(calls,0);
   await assert.rejects(native(()=>r.current.getStreamCollaborators('bad')));await assert.rejects(native(()=>r.current.getStreamCollaboratorBriefs(['bad'])));await assert.rejects(native(()=>r.currentRefresh.loadCollabSnapshot('bad')));assert.equal(calls,0);assert.equal(f.pgCalls,0);
  });

  await t.test('without a native scope the ported modules still run the unchanged PostgreSQL path',async()=>{
   await reset();await seed();flag('WATCH_COLLAB_REFRESH_ENABLED','1');flag('EXTERNAL_LIVE_PAGES_ENABLED','1');
   const pairs=[[m=>m.getStreamCollaborators(id(101)),'current','original'],[m=>m.getStreamCollaborators(id(101),{persistedOnly:true,limit:24}),'current','original'],[m=>m.getStreamCollaboratorBriefs([id(101),id(102)]),'current','original'],[m=>m.loadCollabSnapshot(id(101)),'currentRefresh','originalRefresh'],[m=>invoke(m,'youtube','host-video'),'currentRoute','originalRoute'],[m=>invoke(m,'twitch','ext30-live'),'currentRoute','originalRoute']];
   for(const [run,now,then]of pairs){const expected=await source(()=>run(r[then]));resetMeter();assert.deepEqual(await source(()=>run(r[now])),expected);assert.ok(f.pgCalls>0);assert.equal(calls,0);}
   // No scope and no PostgreSQL: the default path fails rather than reaching D1.
   resetMeter();await assert.rejects(r.current.getStreamCollaborators(id(101)),/Forbidden PostgreSQL fallback/);assert.equal(calls,0);
  });
 }finally{
  globalThis.fetch=savedFetch;delete globalThis.__webCollab;for(const k of envKeys){if(savedEnv[k]===undefined)delete process.env[k];else process.env[k]=savedEnv[k];}
  await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});
 }
});
