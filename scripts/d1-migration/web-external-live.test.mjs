import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const FIXTURE=root+'scripts/d1-migration/fixtures/web-external-live-queries-source.ts';
assert.equal(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex'),'5751c1ae49294ed273de61f0741501d9a695167e26f68407a3c5840fd2512770');
// The PostgreSQL cup-start path as released with migration 0117 (#1343), frozen at f0a594d9; #1363 (migration 0118) left it unchanged.
const CUP_FIXTURE=root+'scripts/d1-migration/fixtures/web-external-live-cup-start-source.ts';
assert.equal(createHash('sha256').update(readFileSync(CUP_FIXTURE)).digest('hex'),'50cb0b5b82e4d68ae8f35b8dd9ff8d6cdcc57c1f62f3e3c250257afffa5db091');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite');
const NOW=Date.parse('2026-09-29T12:00:00Z'),M=60_000,H=60*M;
const stamp=ms=>new Date(ms).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'e1000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
const D1_CLOCK='(SELECT stamp FROM fixture_clock WHERE id=1)';

test('external-live snapshot and viewer interest preserve the PostgreSQL contract on local workerd D1',{timeout:240000},async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-external-live-web-'),savedFetch=globalThis.fetch,realNow=Date.now,savedFlag=process.env.EXTERNAL_LIVE_PAGES_ENABLED;
 const f=globalThis.__externalLiveWeb={pg:null,pgCalls:0,skew:0};let pg,mf;
 // The dispatcher captures Date.now when the module loads. A skewed clock lets
 // the test refill its process token bucket and expire its 30s cache at will.
 Date.now=()=>realNow()+f.skew;process.env.EXTERNAL_LIVE_PAGES_ENABLED='1';
 try{
  globalThis.fetch=async()=>{throw Error('Unadmitted provider request')};
  const bundled=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export * as current from './apps/web/lib/external-live/queries.ts';export * as original from 'source:queries';export * as cupSource from 'cupsource:queries';export {createD1ExternalLiveStore} from './apps/web/lib/external-live/d1-store.ts';export * as cupModule from './packages/db/src/d1/external-live-cup-start.ts';export {cupStartHosts} from './apps/web/lib/campaigns/cup-start.ts';export * as route from './apps/web/app/api/external-live/[streamerId]/[platform]/route.ts';export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';export {withQueryAbort} from './packages/db/src/query-abort.ts';`},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^(cup)?source:/},a=>({path:a.path,namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},a=>({contents:readFileSync(a.path.startsWith('cupsource:')?CUP_FIXTURE:FIXTURE,'utf8'),loader:'ts',resolveDir:root+'apps/web/lib/external-live'}));
   const aliases={'@tsukimi/db':'db','next/server':'next',postgres:'pg'};
   b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({db:`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';export function getDb(){const f=globalThis.__externalLiveWeb;f.pgCalls++;assertPostgresStorageAllowed();if(!f.pg)throw Error('Forbidden PostgreSQL fallback');return f.pg}`,next:'export const NextResponse={json:(body,init)=>Response.json(body,init)}',pg:'export default function(){throw Error("Forbidden PostgreSQL connection")}'})[a.path]}));
  }}]});writeFileSync(dir+'/runtime.mjs',bundled.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));

  // PostgreSQL oracle: real source functions, one adjustable clock.
  pg=new PGlite();await pg.exec(`CREATE TABLE public.fixture_clock(stamp timestamptz NOT NULL);INSERT INTO public.fixture_clock VALUES('${stamp(NOW)}');CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql STABLE AS $$SELECT stamp FROM public.fixture_clock$$;SET search_path=public,pg_catalog`);
  for(const en of catalog.enums)await pg.exec('CREATE TYPE '+q(en.name)+' AS ENUM('+en.labels.map(x=>"'"+x+"'").join(',')+')');
  const guard=readFileSync(root+'packages/db/migrations/0100_reject_wrong_kamito_account.sql','utf8'),begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  const tables=['channel','stream','external_streamer','external_stream','external_live_control','external_streamer_live_state','external_live_cup_schedule','external_live_cup_account'];
  for(const name of tables){const table=catalog.tables.find(x=>x.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');}
  for(const [file,name,signature]of [['0080_external_live_destinations.sql','external_live_accounts','uuid'],['0085_external_live_interest.sql','request_external_live','uuid,text']]){
   const text=readFileSync(root+'packages/db/migrations/'+file,'utf8'),found=text.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$fn\\$;'));assert.ok(found,'source definition '+name);await pg.exec(found[0]);
   assert.equal((await pg.query(`SELECT md5(pg_get_functiondef('public.${name}(${signature})'::regprocedure)) AS hash`)).rows[0].hash,catalog.functions.find(x=>x.name===name).definitionMd5,name+' source drift');
   await pg.exec(found[0].replaceAll('now()','public.now()'));
  }
  // Migrations 0117 and 0118 after the existing ones: 0117's title helper (unused since 0118) and BEFORE UPDATE
  // cadence trigger; 0118's schedule hint, opener and three-minute cadence body. Each is pinned to production's definition.
  const cupSql=readFileSync(root+'packages/db/migrations/0117_external_live_cup_start.sql','utf8'),scheduleSql=readFileSync(root+'packages/db/migrations/0118_external_live_cup_schedule.sql','utf8');
  for(const [source,name,signature] of [[cupSql,'external_live_cup_start_until','text[],text,timestamptz'],[scheduleSql,'request_external_live_cup_start','uuid,text,text[],text'],[scheduleSql,'external_live_fast_cadence',''],[scheduleSql,'open_external_live_cup_windows','timestamptz']]){
   const found=source.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$fn\\$;'));assert.ok(found,'0117/0118 definition '+name);await pg.exec(found[0]);
   assert.equal((await pg.query(`SELECT md5(pg_get_functiondef('public.${name}(${signature})'::regprocedure)) AS hash`)).rows[0].hash,catalog.functions.find(x=>x.name===name).definitionMd5,name+' source drift');
   await pg.exec(found[0].replaceAll('now()','public.now()'));
  }
  const cadenceTrigger=catalog.tables.find(x=>x.name==='external_streamer_live_state').triggers.find(x=>x.name==='external_live_fast_cadence');
  assert.ok(cupSql.includes('CREATE TRIGGER external_live_fast_cadence BEFORE UPDATE ON public.external_streamer_live_state'),'0117 creates the cadence trigger');assert.ok(!scheduleSql.includes('CREATE TRIGGER'),'0118 keeps it as created');
  await pg.exec(cadenceTrigger.definition.replaceAll('now()','public.now()'));
  const pgDb=drizzle(pg),db=new Proxy(pgDb,{get(target,key){if(key==='execute')return async query=>(await target.execute(query)).rows;const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});

  // Local workerd D1 with the generated schema and the same adjustable clock.
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'external-live-web',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'external-live-web-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(id INTEGER PRIMARY KEY,stamp TEXT NOT NULL)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(1,?)').bind(stamp(NOW)).run();
  const clock=sql=>sql.replaceAll("'now'",D1_CLOCK);
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.startsWith('CREATE TABLE')?s.sql.replaceAll("'now'","'"+stamp(NOW)+"'"):clock(s.sql)).run();
  let calls=0,reads=0,writes=0,bytes=0,hook=null,late=false;const seen=new Map(),raw=new WeakMap();
  const wrap=(statement,sql,params=[])=>{const w={bind:(...v)=>{assert.ok(v.length<=100);return wrap(statement.bind(...v),sql,v);}};raw.set(w,{statement,sql,params});return w;};
  const binding={prepare:text=>{const sql=clock(late&&(text.startsWith('UPDATE app_external_live_command')||text.startsWith('UPDATE app_external_live_cup_start'))?text.replaceAll(YOUTUBE_CLOCK_MS,'('+YOUTUBE_CLOCK_MS+'+1000)'):text);assert.ok(Buffer.byteLength(sql)<100_000);return wrap(d1.prepare(sql),sql);},
   batch:async ss=>{const n=++calls;if(hook?.before)await hook.before(n,ss.map(s=>raw.get(s).sql));const rows=await d1.batch(ss.map(s=>raw.get(s).statement));for(let i=0;i<rows.length;i++){reads+=rows[i].meta.rows_read;writes+=rows[i].meta.rows_written;const {sql,params}=raw.get(ss[i]);seen.set(sql,params);}bytes+=Buffer.byteLength(JSON.stringify(rows));return hook?.after?hook.after(n,rows):rows;}};
  const options={binding,namespace:'external-live-fixture',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:10000};
  const native=(fn,namespace=options.namespace)=>r.withNativeWebStorage({...options,namespace},fn),source=async fn=>{f.pg=db;try{return await fn();}finally{f.pg=null;}};
  const meter=()=>{calls=reads=writes=bytes=0;f.pgCalls=0;hook=null;late=false;};
  // Refill all16 process tokens and expire every completed30s entry.
  const tick=()=>{f.skew+=17*30_000;};
  const clockAt=async ms=>{await pg.query('UPDATE fixture_clock SET stamp=$1',[stamp(ms)]);await d1.prepare('UPDATE fixture_clock SET stamp=? WHERE id=1').bind(stamp(ms)).run();};
  const put=async(name,rows)=>{const table=catalog.tables.find(x=>x.name===name);for(const row of rows){const keys=Object.keys(row);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const c=table.columns.find(c=>c.name===k),v=row[k];return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;})).run();}};
  const update=async(name,values,where)=>{const keys=Object.keys(values),vals=Object.values(values);await pg.query('UPDATE '+name+' SET '+keys.map((k,i)=>q(k)+'=$'+(i+1)).join(',')+' WHERE '+where,vals);await d1.prepare('UPDATE public__'+name+' SET '+keys.map(k=>q(k)+'=?').join(',')+' WHERE '+where).bind(...vals.map(v=>typeof v==='boolean'?Number(v):v)).run();};
  const stateColumns=catalog.tables.find(x=>x.name==='external_streamer_live_state').columns;
  /** Both backends' queue rows, normalized alike; `states` requires them equal. */
  const stateRows=async()=>{
   const norm=rows=>rows.map(row=>Object.fromEntries(stateColumns.map(c=>{const v=row[c.name];return[c.name,v===null?null:c.type==='boolean'?Boolean(v):c.type==='jsonb'?JSON.parse(v):String(v)];})));
   const p=norm((await pg.query('SELECT '+stateColumns.map(c=>c.type==='timestamp with time zone'?`to_char(${q(c.name)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${q(c.name)}`:['bigint','jsonb','uuid','date'].includes(c.type)?`${q(c.name)}::text AS ${q(c.name)}`:q(c.name)).join(',')+' FROM external_streamer_live_state ORDER BY external_streamer_id,platform')).rows);
   const d=norm((await d1.prepare('SELECT '+stateColumns.map(c=>c.type==='bigint'?`CAST(${q(c.name)} AS TEXT) AS ${q(c.name)}`:q(c.name)).join(',')+' FROM public__external_streamer_live_state ORDER BY external_streamer_id,platform').all()).results);
   return {source:p,native:d};
  };
  const states=async()=>{const {source,native}=await stateRows();assert.deepEqual(native,source,'queue state');return native;};
  const person=(n,extra={})=>({id:id(n),raw_name:'person'+n,display_name:'外部 '+n,platform:'twitch',platform_handle:'person'+n,platform_channel_id:String(1000+n),channel_url:'https://www.twitch.tv/person'+n,avatar_url:'https://static.example/avatar'+n+'.png',review_status:'approved',...extra});
  const broadcast=(n,owner,extra={})=>({id:id(n),external_streamer_id:id(owner),platform:'twitch',platform_video_id:'broadcast'+n,title:'配信 '+n,status:'live',actual_start_at:'2026-09-29T11:00:00.000000Z',expires_at:'2026-09-30T00:00:00.000000Z',...extra});
  const state=(n,extra={})=>({external_streamer_id:id(n),platform:'twitch',account_key:String(1000+n),state:'offline',checked_at:stamp(NOW-5*M),requested_at:stamp(NOW-H),next_check_at:stamp(NOW+H),wanted_until:stamp(NOW-H),...extra});
  // Broadcast rows are seeded before the control row: the native observation
  // trigger (covered by its own suite) stays idle, exactly like the oracle,
  // which installs only the two functions under test.
  const reset=async({people=[],broadcasts=[],control={enabled:true},queue=[],channels=[],streams=[],cup=[],windows=[]}={})=>{
   for(const name of ['external_live_cup_account','external_live_cup_schedule','external_streamer_live_state','external_stream','external_streamer','external_live_control','stream','channel'])await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('TRUNCATE '+tables.join(','));await clockAt(NOW);
   await put('channel',channels);await put('stream',streams);
   await put('external_streamer',people);await put('external_live_cup_account',cup.map(person=>({external_streamer_id:person})));await put('external_live_cup_schedule',windows);
   await put('external_stream',broadcasts);if(control)await put('external_live_control',[{id:true,twitch_day:'2026-09-29',twitch_requests:0,...control}]);await put('external_streamer_live_state',queue);meter();
  };
  // Three-way: frozen source, the edited module's own PostgreSQL path, native D1.
  const snapshot=async(person,platform)=>{tick();const expected=await source(()=>r.original.getExternalLive(person,platform));assert.deepEqual(await source(()=>r.current.getExternalLive(person,platform,db)),expected,'PostgreSQL path changed');meter();const actual=await native(()=>r.current.getExternalLive(person,platform));assert.deepEqual(actual,expected);assert.equal(f.pgCalls,0);assert.equal(writes,0);assert.ok(calls<=1);return actual;};
  const interest=async(person,platform)=>{tick();const expected=await source(()=>r.original.requestExternalLiveInterest(person,platform));meter();const actual=await native(()=>r.current.requestExternalLiveInterest(person,platform));assert.deepEqual(actual,expected);assert.equal(f.pgCalls,0);await states();return actual;};
  const failure=async fn=>{try{await fn();}catch(error){return{name:error.name,message:error.message,issues:error.issues};}assert.fail('expected rejection');};

  await t.test('approved accounts, platform order, truncation and URL byte bounds match the source',async()=>{
   const astral='𝒳'.repeat(130),kana='あ'.repeat(340);
   await reset({people:[
    person(20,{secondary_platform:'youtube',secondary_channel_id:'UC'+'a'.repeat(22),secondary_handle:'@サブ',secondary_channel_url:'https://www.youtube.com/@サブ'}),
    person(21,{raw_name:astral,display_name:null,platform_handle:'ｈ'.repeat(200),avatar_url:'https://a/'+kana,channel_url:'https://b/'+'c'.repeat(1014)}),
    person(22,{review_status:'pending'}),person(23,{review_status:'rejected'}),
    person(24,{platform_channel_id:'',platform_handle:'MiXeD',avatar_url:null,channel_url:'https://b/'+'c'.repeat(1015)}),
    person(25),
    person(26,{platform:'niconico',secondary_platform:'youtube',secondary_channel_id:'UC'+'b'.repeat(22),secondary_handle:null,secondary_channel_url:'https://www.youtube.com/channel/UC'+'b'.repeat(22)}),
    person(27,{platform:null,secondary_platform:'twitch',secondary_channel_id:'2027',secondary_handle:'second27'}),
    person(28,{platform_channel_id:null,platform_handle:null,secondary_platform:'youtube',secondary_channel_id:'',secondary_handle:'@only28'}),
    person(29,{platform_handle:null,display_name:''}),
   ],broadcasts:[broadcast(50,20)],queue:[
    state(20,{state:'live',current_stream_id:id(50),broadcast_id:'777',checked_at:stamp(NOW-M),revision:'3'}),
    state(24,{account_key:'MiXeD'}),state(25,{account_key:'replaced-account',revision:'9'}),
   ]});
   const live=await snapshot(id(20),'twitch');assert.deepEqual(live.platforms,['twitch','youtube']);assert.equal(live.state,'live');assert.equal(live.revision,'3');assert.deepEqual(live.broadcast,{id:id(50),videoId:'broadcast50',title:'配信 50',status:'live',thumbnailUrl:null,start:'2026-09-29T11:00:00+00:00'});
   const other=await snapshot(id(20),'youtube');assert.equal(other.state,'checking');assert.equal(other.handle,'@サブ');assert.equal(other.channelUrl,'https://www.youtube.com/@サブ');assert.equal(other.revision,'0');
   const cut=await snapshot(id(21),'twitch');assert.equal([...cut.displayName].length,128);assert.equal([...cut.handle].length,128);assert.equal(cut.avatarUrl,null);assert.equal(Buffer.byteLength(cut.channelUrl),1024);
   assert.equal(await snapshot(id(22),'twitch'),null);assert.equal(await snapshot(id(23),'twitch'),null);
   const handle=await snapshot(id(24),'twitch');assert.equal(handle.state,'offline');assert.equal(handle.channelUrl,null);
   const replaced=await snapshot(id(25),'twitch');assert.equal(replaced.state,'checking');assert.equal(replaced.checkedAt,null);assert.equal(replaced.revision,'0');
   assert.deepEqual((await snapshot(id(26),'youtube')).platforms,['youtube']);assert.equal(await snapshot(id(26),'twitch'),null);
   assert.equal(await snapshot(id(27),'twitch'),null);assert.deepEqual((await snapshot(id(28),'youtube')).platforms,['youtube']);assert.equal(await snapshot(id(28),'twitch'),null);
   const blank=await snapshot(id(29),'twitch');assert.equal(blank.displayName,'');assert.equal(blank.handle,null);
   assert.equal(await snapshot(id(999),'twitch'),null);assert.deepEqual(await snapshot(id(20).toUpperCase(),'twitch'),live);
  });

  await t.test('freshness boundaries, stale pointers and broadcast projection match to the microsecond',async()=>{
   await reset({people:[person(30),person(31),person(32,{platform:'youtube',platform_channel_id:'UC'+'c'.repeat(22),secondary_platform:'twitch',secondary_channel_id:'3032',secondary_handle:'second32'})],broadcasts:[
    broadcast(60,30),broadcast(61,31),broadcast(62,32,{platform:'youtube',status:'ended',platform_video_id:'same-video'}),
    broadcast(63,30,{status:'ended',platform_video_id:'vod63'}),
    broadcast(64,30,{status:'scheduled',actual_start_at:null,scheduled_start_at:'2026-09-30T01:02:03.123450Z'}),
    broadcast(65,30,{actual_start_at:null,title:'あ'.repeat(300),thumbnail_url:'https://t/'+'x'.repeat(1015)}),
    broadcast(66,30,{title:null}),broadcast(67,30,{title:'😀'.repeat(260),thumbnail_url:'https://t/'+'y'.repeat(1014),actual_start_at:'2026-09-29T10:59:59.999999Z'}),
    broadcast(68,32,{platform:'twitch',status:'ended',platform_video_id:'vod68'}),
   ],queue:[state(30,{state:'live',current_stream_id:id(60),checked_at:stamp(NOW-M)}),state(32,{platform:'youtube',account_key:'UC'+'c'.repeat(22),state:'live',current_stream_id:id(62),broadcast_id:'same-video',checked_at:stamp(NOW-M)}),state(32,{account_key:'3032',state:'offline',current_stream_id:id(68),broadcast_id:'vod68'})]});
   const where=`external_streamer_id='${id(30)}'`,base={state:'live',current_stream_id:id(60),broadcast_id:null,checked_at:stamp(NOW-M),revision:'0'};
   const cases=[
    [{checked_at:'2026-09-29T11:35:00.000000Z'},'live'],[{checked_at:'2026-09-29T11:34:59.999999Z'},'unavailable'],
    [{state:'offline',current_stream_id:null,checked_at:'2026-09-29T11:40:00.000000Z'},'offline'],[{state:'offline',current_stream_id:null,checked_at:'2026-09-29T11:39:59.999999Z'},'unavailable'],
    [{state:'offline',checked_at:'2026-09-29T11:36:00.000000Z'},'unavailable'],[{current_stream_id:null},'unavailable'],[{checked_at:null},'live'],
    [{state:'unavailable'},'unavailable'],[{state:'checking',current_stream_id:null,checked_at:null},'checking'],
    [{checked_at:'2026-09-29T11:59:59.123999Z'},'live'],[{revision:'9223372036854775807'},'live'],[{revision:'9007199254740993'},'live'],
    [{current_stream_id:id(61)},'unavailable'],[{current_stream_id:id(62)},'unavailable'],
    [{state:'offline',current_stream_id:id(63),broadcast_id:'vod63'},'offline'],[{state:'offline',current_stream_id:id(63),broadcast_id:null},'offline'],[{state:'offline',current_stream_id:id(63),broadcast_id:'VOD63'},'offline'],
    [{state:'offline',current_stream_id:id(64)},'offline'],[{current_stream_id:id(65)},'live'],[{current_stream_id:id(67)},'live'],
   ];
   const results=[];for(const [values,expected]of cases){await update('external_streamer_live_state',{...base,...values},where);await states();const result=await snapshot(id(30),'twitch');assert.equal(result.state,expected,JSON.stringify(values));results.push(result);}
   assert.equal(results[6].checkedAt,null);assert.equal(results[9].checkedAt,'2026-09-29T11:59:59.123Z');assert.equal(results[10].revision,'9223372036854775807');assert.equal(results[11].revision,'9007199254740993');
   assert.equal(results[12].broadcast,null);assert.equal(results[13].broadcast,null);assert.equal(results[14].broadcast,null);assert.equal(results[15].broadcast.videoId,'vod63');assert.equal(results[16].broadcast.videoId,'vod63');
   assert.equal(results[17].broadcast.start,'2026-09-30T01:02:03.12345+00:00');assert.deepEqual([results[18].broadcast.start,results[18].broadcast.title.length,results[18].broadcast.thumbnailUrl],[null,256,null]);
   assert.equal([...results[19].broadcast.title].length,256);assert.equal(Buffer.byteLength(results[19].broadcast.thumbnailUrl),1024);assert.equal(results[19].broadcast.start,'2026-09-29T10:59:59.999999+00:00');
   // Only a Twitch recording that equals the remembered broadcast is withheld.
   assert.equal((await snapshot(id(32),'youtube')).broadcast.videoId,'same-video');assert.equal((await snapshot(id(32),'twitch')).broadcast,null);
   await update('external_streamer_live_state',{...base,current_stream_id:id(66)},where);tick();const expected=await failure(()=>source(()=>r.original.getExternalLive(id(30),'twitch')));meter();const actual=await failure(()=>native(()=>r.current.getExternalLive(id(30),'twitch')));assert.equal(expected.name,'ZodError');assert.deepEqual(actual,expected);assert.equal(calls,1);assert.equal(f.pgCalls,0);
  });

  await t.test('invalid identities, unsupported platforms and the disabled flag do no storage work',async()=>{
   await reset({people:[person(20)]});
   for(const [person,platform]of [['bad','twitch'],[id(20),'other'],[id(20),'Twitch'],[id(20)+'0','twitch'],['','']]){tick();meter();assert.equal(await native(()=>r.current.getExternalLive(person,platform)),await source(()=>r.original.getExternalLive(person,platform)));assert.equal(await native(()=>r.current.requestExternalLiveInterest(person,platform)),null);assert.equal(calls,0);}
   process.env.EXTERNAL_LIVE_PAGES_ENABLED='0';try{tick();meter();assert.equal(await native(()=>r.current.getExternalLive(id(20),'twitch')),null);assert.equal(await native(()=>r.current.requestExternalLiveInterest(id(20),'twitch')),null);assert.equal(await source(()=>r.original.getExternalLive(id(20),'twitch')),null);assert.equal(calls,0);assert.equal(f.pgCalls,0);}finally{process.env.EXTERNAL_LIVE_PAGES_ENABLED='1';}
  });

  await t.test('viewer interest admits once, then reports the shared twenty-minute cooldown',async()=>{
   await reset({people:[person(20,{secondary_platform:'youtube',secondary_channel_id:'UC'+'a'.repeat(22),secondary_handle:'@サブ'}),person(22,{review_status:'pending'})]});
   assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:1200});assert.equal(calls,2);let rows=await states();assert.equal(rows.length,1);assert.equal(rows[0].wanted_until,stamp(NOW+20*M));assert.equal(rows[0].event_until,null);
   assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:1200});await clockAt(NOW+5*M);assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:900});
   await clockAt(NOW+20*M-1);assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:30});assert.equal((await states())[0].requested_at,stamp(NOW));
   await clockAt(NOW+20*M);assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:1200});rows=await states();assert.equal(rows[0].requested_at,stamp(NOW+20*M));assert.equal(rows[0].wanted_until,stamp(NOW+40*M));
   // The other account of the same person has its own row and cooldown.
   await clockAt(NOW);assert.equal(await interest(id(22),'twitch'),null);assert.equal(await interest(id(999),'twitch'),null);assert.equal(await interest(id(20),'other'),null);
   assert.deepEqual(await interest(id(20).toUpperCase(),'youtube'),{status:'queued',retryAfterSeconds:1200});assert.deepEqual((await states()).map(x=>[x.platform,x.account_key,x.requested_at]),[['twitch','1020',stamp(NOW+20*M)],['youtube','UC'+'a'.repeat(22),stamp(NOW)]]);
  });

  await t.test('each recent request, check or attempt defers; microsecond rounding and both clamps match',async()=>{
   for(const key of ['requested_at','checked_at','last_attempt_at'])for(const [value,status,seconds]of [[stamp(NOW-10*M),'deferred',600],['2026-09-29T11:50:00.000001Z','deferred',601],['2026-09-29T11:40:00.000001Z','deferred',30],[stamp(NOW+H),'deferred',1200]]){
    await reset({people:[person(20)],queue:[state(20,{requested_at:stamp(NOW-H),checked_at:stamp(NOW-H),last_attempt_at:stamp(NOW-H),[key]:value})]});
    assert.deepEqual(await interest(id(20),'twitch'),{status,retryAfterSeconds:seconds},key+' '+value);assert.equal((await states())[0].wanted_until,stamp(NOW-H));
   }
   await reset({people:[person(20)],queue:[state(20,{checked_at:null,last_attempt_at:null,requested_at:stamp(NOW-20*M)})]});assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:1200});
   await reset({people:[person(20)],queue:[state(20,{wanted_until:stamp(NOW+M),checked_at:stamp(NOW-M)})]});assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:1140});
  });

  await t.test('a viewer visit never promotes to event priority, shortens backoff or replaces an account',async()=>{
   const held={requested_at:stamp(NOW-20*M),checked_at:stamp(NOW-20*M),last_attempt_at:stamp(NOW-20*M),next_check_at:stamp(NOW+H),wanted_until:stamp(NOW-H),failures:4,event_until:stamp(NOW-M),lease_token:id(999),lease_until:stamp(NOW+M),revision:'7'};
   await reset({people:[person(20)],queue:[state(20,held)]});assert.deepEqual(await interest(id(20),'twitch'),{status:'queued',retryAfterSeconds:1200});
   const [row]=await states();assert.deepEqual([row.next_check_at,row.event_until,row.failures,row.lease_token,row.lease_until,row.revision,row.state],[stamp(NOW+H),stamp(NOW-M),'4',id(999),stamp(NOW+M),'7','offline']);assert.equal(row.wanted_until,stamp(NOW+20*M));
   await reset({people:[person(20)],queue:[state(20,{...held,account_key:'old-account'})]});assert.deepEqual(await interest(id(20),'twitch'),{status:'unavailable',retryAfterSeconds:30});assert.deepEqual((await states()).map(x=>[x.account_key,x.wanted_until,x.requested_at]),[['old-account',stamp(NOW-H),stamp(NOW-20*M)]]);
  });

  await t.test('disabled or missing control admits nothing and reports the fixed sixty-second retry',async()=>{
   await reset({people:[person(20)],control:{enabled:false}});assert.deepEqual(await interest(id(20),'twitch'),{status:'unavailable',retryAfterSeconds:60});assert.deepEqual(await states(),[]);
   await reset({people:[person(20)],control:{enabled:false},queue:[state(20)]});assert.deepEqual(await interest(id(20),'twitch'),{status:'unavailable',retryAfterSeconds:60});assert.equal((await states())[0].requested_at,stamp(NOW-H));
   await reset({people:[person(20)],control:null});assert.equal(await interest(id(20),'twitch'),null);assert.deepEqual(await states(),[]);
  });

  await t.test('simultaneous visits compete for one admission; each request is one atomic batch plus one read',async()=>{
   await reset({people:[person(20)]});tick();meter();const batches=[];hook={before:(_n,sqls)=>{batches.push(sqls.length);}};
   const results=await Promise.all(Array.from({length:6},(_,i)=>native(()=>r.current.requestExternalLiveInterest(id(20),'twitch'),'visitor-'+i)));
   assert.deepEqual(results,Array(6).fill({status:'queued',retryAfterSeconds:1200}));assert.equal(calls,12);assert.deepEqual(batches.sort(),[1,1,1,1,1,1,3,3,3,3,3,3]);assert.equal(f.pgCalls,0);
   const rows=(await d1.prepare('SELECT requested_at,wanted_until,event_until,CAST(revision AS TEXT) AS revision FROM public__external_streamer_live_state').all()).results;assert.deepEqual(rows,[{requested_at:stamp(NOW),wanted_until:stamp(NOW+20*M),event_until:null,revision:'0'}]);
   assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_external_live_command').first()).n,0);
   // In-flight visits for one identity and storage scope share one admission.
   await clockAt(NOW+20*M);tick();meter();const joined=await native(()=>Promise.all([r.current.requestExternalLiveInterest(id(20),'twitch'),r.current.requestExternalLiveInterest(id(20).toUpperCase(),'twitch')]));assert.deepEqual(joined,Array(2).fill({status:'queued',retryAfterSeconds:1200}));assert.equal(calls,2);
   // A shared admission outlives the request that started it: a second visitor
   // who joined it still gets the outcome after the first one has gone away.
   await clockAt(NOW+40*M);tick();meter();let abandoned;await native(async()=>{abandoned=r.current.requestExternalLiveInterest(id(20),'twitch');abandoned.catch(()=>{});});
   const late=await native(()=>r.current.requestExternalLiveInterest(id(20),'twitch'));assert.deepEqual(late,{status:'queued',retryAfterSeconds:1200});assert.deepEqual(await abandoned,late);assert.equal(calls,2);assert.equal(f.pgCalls,0);
  });

  await t.test('expired commands roll back; lost, malformed or failed replies are never retried or replayed',async()=>{
   await reset({people:[person(20)]});tick();meter();late=true;await assert.rejects(native(()=>r.current.requestExternalLiveInterest(id(20),'twitch')),/expired/i);assert.equal(calls,1);
   assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__external_streamer_live_state').first()).n,0);assert.equal((await d1.prepare('SELECT count(*) AS n FROM app_external_live_command').first()).n,0);
   // A committed admission whose reply is lost keeps its cooldown.
   tick();meter();hook={after:()=>{throw Error('lost external live acknowledgement');}};await assert.rejects(native(()=>r.current.requestExternalLiveInterest(id(20),'twitch')),/lost external live acknowledgement/);assert.equal(calls,1);assert.equal(f.pgCalls,0);
   assert.equal((await d1.prepare('SELECT requested_at FROM public__external_streamer_live_state').first()).requested_at,stamp(NOW));
   await clockAt(NOW+M);tick();meter();assert.deepEqual(await native(()=>r.current.requestExternalLiveInterest(id(20),'twitch')),{status:'queued',retryAfterSeconds:1140});assert.equal((await d1.prepare('SELECT requested_at FROM public__external_streamer_live_state').first()).requested_at,stamp(NOW));
   for(const corrupt of [rows=>rows.map((x,i)=>i===1?{...x,results:[{request_id:'wrong',wire:'true'}]}:x),rows=>rows.map((x,i)=>i===1?{...x,results:[{...x.results[0],wire:'false'}]}:x),rows=>rows.slice(0,2),rows=>rows.map((x,i)=>i===2?{...x,success:false}:x)]){tick();meter();hook={after:(n,rows)=>n===1?corrupt(rows):rows};await assert.rejects(native(()=>r.current.requestExternalLiveInterest(id(20),'twitch')),/acknowledgement/i);assert.equal(calls,1);}
   for(const corrupt of [()=>{throw Error('unknown status outcome');},rows=>[{...rows[0],success:false}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_read:null}}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_written:1}}],rows=>[{...rows[0],results:[{status:'promoted',retryAfterSeconds:1}]}],rows=>[{...rows[0],results:[{pad:'x'.repeat(140000)}]}]]){tick();meter();hook={after:(n,rows)=>n===2?corrupt(rows):rows};await assert.rejects(native(()=>r.current.requestExternalLiveInterest(id(20),'twitch')));assert.equal(calls,2);assert.equal(f.pgCalls,0);}
   for(const corrupt of [()=>{throw Error('unknown snapshot outcome');},rows=>[{...rows[0],success:false}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_read:null}}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_written:1}}],rows=>[{...rows[0],results:[{pad:'x'.repeat(140000)}]}],rows=>[{...rows[0],results:[rows[0].results[0],rows[0].results[0]]}]]){tick();meter();hook={after:(_n,rows)=>corrupt(rows)};await assert.rejects(native(()=>r.current.getExternalLive(id(20),'twitch')));assert.equal(calls,1);assert.equal(f.pgCalls,0);}
  });

  await t.test('process budget, 30s snapshot reuse and uncached admissions match the source dispatcher',async()=>{
   await reset({people:Array.from({length:4},(_,i)=>person(20+i))});
   const sequence=async(run,get)=>{const out=[];for(let n=20;n<35;n++)out.push(await run(()=>get().getExternalLive(id(n),'twitch')).then(v=>v?.id??null,e=>e.message));out.push(await run(()=>get().getExternalLive(id(20),'twitch')).then(v=>v?.id??null,e=>e.message));for(let i=0;i<2;i++)out.push(await run(()=>get().requestExternalLiveInterest(id(20),'twitch')).then(v=>v.status,e=>e.message));return out;};
   tick();const expected=await sequence(source,()=>r.original);meter();const actual=await sequence(native,()=>r.current);assert.deepEqual(actual,expected);
   // Reads keep three tokens for the dearest admission (a cup-start hint's
   // three statements; apps/web/lib/external-live/cache.ts): thirteen distinct
   // reads, two refusals, the cached first identity, one admission, one refusal.
   assert.deepEqual(actual.slice(13),['External live read budget unavailable','External live read budget unavailable',id(20),'queued','External live read budget unavailable']);assert.equal(calls,15);assert.equal(f.pgCalls,0);
   tick();meter();for(let i=0;i<2;i++)await native(()=>r.current.requestExternalLiveInterest(id(21),'twitch'));assert.equal(calls,4);
  });

  await t.test('PostgreSQL stays the default; storage scopes never share a snapshot or an executor',async()=>{
   await reset({people:[person(20)],queue:[state(20)]});tick();const expected=await source(()=>r.original.getExternalLive(id(20),'twitch'));meter();
   assert.deepEqual(await source(()=>r.current.getExternalLive(id(20),'twitch')),expected);assert.equal(f.pgCalls,1);assert.equal(calls,0);
   assert.deepEqual(await native(()=>r.current.getExternalLive(id(20),'twitch')),expected);assert.equal(calls,1);assert.equal(f.pgCalls,1);
   assert.deepEqual(await native(()=>r.current.getExternalLive(id(20),'twitch'),'another-database'),expected);assert.equal(calls,2);
   assert.deepEqual(await native(()=>r.current.getExternalLive(id(20),'twitch')),expected);assert.equal(calls,2);
   assert.deepEqual(await source(()=>r.current.getExternalLive(id(20),'twitch',db)),expected);assert.deepEqual(await source(()=>r.current.requestExternalLiveInterest(id(20),'twitch',db)),await source(()=>r.original.requestExternalLiveInterest(id(20),'twitch',db)));
   meter();await assert.rejects(native(()=>r.current.getExternalLive(id(20),'twitch',db)),/native/i);await assert.rejects(native(()=>r.current.requestExternalLiveInterest(id(20),'twitch',db)),/native/i);assert.equal(calls,0);assert.equal(f.pgCalls,0);
  });

  await t.test('actual GET and POST handlers keep status, body and cache headers',async()=>{
   await reset({people:[person(20),person(22,{review_status:'pending'})],broadcasts:[broadcast(50,20)],queue:[state(20,{state:'live',current_stream_id:id(50),checked_at:stamp(NOW-21*M),requested_at:stamp(NOW-21*M)})]});
   const get=async(person,platform)=>{const response=await r.route.GET(new Request('https://test.invalid/api/external-live'),{params:Promise.resolve({streamerId:person,platform})});return{status:response.status,cache:response.headers.get('cache-control'),body:await response.text()};};
   const post=async(person,platform,origin='https://test.invalid')=>{const response=await r.route.POST(new Request('https://test.invalid/api/external-live',{method:'POST',headers:{origin}}),{params:Promise.resolve({streamerId:person,platform})});return{status:response.status,cache:response.headers.get('cache-control'),retry:response.headers.get('retry-after'),body:await response.text()};};
   for(const [person,platform,status]of [[id(20),'twitch',200],[id(22),'twitch',404],[id(999),'youtube',404],['bad','twitch',400],[id(20),'other',400]]){tick();const expected=await source(()=>get(person,platform));meter();const actual=await native(()=>get(person,platform));assert.deepEqual(actual,expected);assert.equal(actual.status,status);assert.equal(f.pgCalls,0);}
   tick();meter();assert.equal((await native(()=>post(id(20),'twitch','https://attacker.invalid'))).status,403);assert.equal(calls,0);
   for(const [person,status]of [[id(20),202],[id(20),202],[id(22),404]]){tick();const expected=await source(()=>post(person,'twitch'));meter();const actual=await native(()=>post(person,'twitch'));assert.deepEqual(actual,expected);assert.equal(actual.status,status);assert.equal(f.pgCalls,0);await states();}
   tick();meter();hook={after:()=>{throw Error('lost reply');}};assert.deepEqual(await native(()=>post(id(20),'twitch')),{status:503,cache:'no-store',retry:null,body:'{"error":"Live status temporarily unavailable"}'});assert.equal(calls,1);
   tick();meter();hook={after:()=>{throw Error('lost reply');}};const failed=await native(()=>get(id(20),'twitch'));assert.equal(failed.status,503);assert.equal(failed.cache,'no-store');assert.equal(calls,1);
  });

  // CR Cup cup-start on the schedule (migration 0118): the native store answers
  // exactly as the source function, row for row, and the native cadence trigger
  // acts on every writer's update exactly as the source BEFORE UPDATE trigger
  // with 0118's three-minute body does. The hosts and the title pattern are
  // validated but decide nothing: today's schedule row and the account list do.
  // NOW is 21:00 JST on 2026-09-29; OPEN is that day's window, 20:59-21:44 JST.
  const KAMITO='fc1d7b0a-b7e6-4092-ab8d-34a6b10b234d',DEPPY='042d28ac-9bcc-4b23-a4ee-e0ad533109b9';
  const CUP=r.cupStartHosts(KAMITO).titlePattern,NINE=r.cupStartHosts(DEPPY).slugs;
  assert.deepEqual(r.cupStartHosts(KAMITO).slugs,['yakumo-beni']);assert.equal(NINE.length,9);assert.ok(NINE.includes('ichinose-uruha'));
  const cupStore=r.createD1ExternalLiveStore(binding);
  const pov=(person,channelId,extra={})=>({id:person,raw_name:'pov '+channelId,display_name:'POV',platform:'youtube',platform_handle:'pov'+channelId.slice(-4),platform_channel_id:channelId,channel_url:'https://www.youtube.com/channel/'+channelId,review_status:'approved',...extra});
  const kamito=(extra={})=>pov(KAMITO,'UCgYCMluaLpERsyNXlPOvBtA',extra),deppy=(extra={})=>pov(DEPPY,'UCPjqX0S97TTddejEXZMSNSw',extra);
  const TODAY='2026-09-29',slot=(opens,closes,day=TODAY)=>({day,opens_at:typeof opens==='string'?opens:stamp(opens),closes_at:typeof closes==='string'?closes:stamp(closes)});
  const OPEN=slot(NOW-M,NOW+44*M),W=stamp(NOW+44*M);
  const own=(person,extra={})=>({external_streamer_id:person,platform:'youtube',account_key:person===KAMITO?'UCgYCMluaLpERsyNXlPOvBtA':'UCPjqX0S97TTddejEXZMSNSw',state:'offline',checked_at:stamp(NOW-H),requested_at:stamp(NOW-H),next_check_at:stamp(NOW+20*M),wanted_until:stamp(NOW-H),...extra});
  const pgCup=async(person,platform,slugs,pattern)=>(await pg.query('SELECT public.request_external_live_cup_start($1::uuid,$2::text,CASE WHEN $3::jsonb IS NULL THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text($3::jsonb)) END,$4::text) AS early',[person,platform,slugs===null?null:JSON.stringify(slugs),pattern])).rows[0].early;
  const cupCommands=async()=>(await d1.prepare('SELECT count(*) AS n FROM app_external_live_cup_start').first()).n;
  /** Source function versus native store on equal state: one native round trip; every queue row is compared after. */
  const cup=async(person,slugs=['yakumo-beni'],pattern=CUP,platform='youtube')=>{
   const expected=await pgCup(person,platform,slugs,pattern);meter();
   const actual=await cupStore.cupStart(person,platform,slugs,pattern);
   assert.equal(actual,expected,JSON.stringify({person,slugs,pattern,platform}));assert.equal(calls,1,'cup-start round trips');assert.equal(f.pgCalls,0);assert.equal(await cupCommands(),0);
   await states();return actual;
  };
  const KW=`external_streamer_id='${KAMITO}' AND platform='youtube'`;
  const pick=(row,...keys)=>keys.map(k=>row[k]);

  await t.test('cup-start (0118) answers from today\'s scheduled window: none before it opens or without a row for today, opened inside (once; a replay changes nothing), closed from its end',async()=>{
   await reset({people:[kamito(),deppy(),pov(id(40),'UC'+'f'.repeat(22))],cup:[KAMITO,DEPPY,id(40)]});
   assert.equal(await cup(KAMITO),'none');assert.deepEqual(await states(),[]);
   await put('external_live_cup_schedule',[slot('2026-09-30T11:20:00.000000Z','2026-09-30T12:05:00.000000Z','2026-09-30')]);
   assert.equal(await cup(KAMITO),'none','tomorrow\'s window opens nothing today');
   await put('external_live_cup_schedule',[slot(NOW+M,NOW+46*M)]);
   assert.equal(await cup(KAMITO),'none','today\'s window has not opened');await clockAt(NOW+M-1);assert.equal(await cup(KAMITO),'none');assert.deepEqual(await states(),[]);
   await clockAt(NOW+M);assert.equal(await cup(KAMITO),'opened');
   const E=stamp(NOW+46*M),[row]=await states();
   assert.deepEqual(pick(row,'cup_window_day','cup_window_until','event_until','wanted_until','next_check_at','requested_at','state','account_key'),[TODAY,E,E,E,stamp(NOW+M),stamp(NOW+M),'checking','UCgYCMluaLpERsyNXlPOvBtA']);
   const granted=await states();
   assert.equal(await cup(KAMITO),'opened');assert.equal(await cup(KAMITO,NINE,'x'),'opened','the hosts and the pattern are validated but decide nothing');
   assert.deepEqual(await states(),granted,'a replay changes nothing');
   assert.equal(await cup(DEPPY,['nekota-tsuna'],'Valorant'),'opened');
   await clockAt(NOW+46*M-1);assert.equal(await cup(KAMITO),'opened');
   await clockAt(NOW+46*M);const before=await states();
   for(const person of [KAMITO,DEPPY,id(40)])assert.equal(await cup(person),'closed',person);
   assert.deepEqual(await states(),before,'after its end nothing is granted or created');
  });

  await t.test('cup-start (0118) keys on the JST day of the request: a window that crosses midnight belongs to its start day, and the next day reads its own row',async()=>{
   // 23:40-00:25 JST belongs to 2026-09-29; the next day's window is 00:30-01:15 JST.
   await reset({people:[kamito()],cup:[KAMITO],windows:[slot('2026-09-29T14:40:00.000000Z','2026-09-29T15:25:00.000000Z'),slot('2026-09-29T15:30:00.000000Z','2026-09-29T16:15:00.000000Z','2026-09-30')]});
   await clockAt(Date.parse('2026-09-29T14:59:59.999Z'));assert.equal(await cup(KAMITO),'opened');
   await clockAt(Date.parse('2026-09-29T15:00:00Z'));const before=await states();assert.equal(await cup(KAMITO),'none','after JST midnight the hint reads the new day\'s row, which has not opened');assert.deepEqual(await states(),before);
   await clockAt(Date.parse('2026-09-29T15:30:00Z'));assert.equal(await cup(KAMITO),'opened');
   assert.deepEqual(pick((await states())[0],'cup_window_day','cup_window_until'),['2026-09-30','2026-09-29T16:15:00.000000Z']);
  });

  await t.test('cup-start (0118) ignores identities that are not listed, listed ones without a matching approved YouTube account and another account\'s row; fresh live evidence answers live without a day',async()=>{
   await reset({people:[kamito(),deppy(),person(20),pov(id(21),'UC'+'p'.repeat(22),{review_status:'pending'}),pov(id(22),'',{platform_handle:''}),pov(id(23),'UC'+'q'.repeat(22))],cup:[KAMITO,DEPPY,id(20),id(21),id(22)],windows:[OPEN]});
   // id(23) is an approved YouTube identity that is not listed; id(999) does not exist.
   for(const person of [id(23),id(20),id(21),id(22),id(999)])assert.equal(await cup(person),'ignored',person);
   assert.deepEqual(await states(),[],'nothing is created for any of them');
   await update('external_streamer',{platform_channel_id:'UCnewAccount000000000000'},`id='${DEPPY}'`);await put('external_streamer_live_state',[own(DEPPY)]);
   const stale=await states();assert.equal(await cup(DEPPY),'ignored');assert.deepEqual(await states(),stale);
   // The fresh-live pre-check is per identity, before the account match.
   await update('external_streamer_live_state',{state:'live',checked_at:stamp(NOW-M)},`external_streamer_id='${DEPPY}'`);assert.equal(await cup(DEPPY),'live');
   await put('external_streamer_live_state',[own(KAMITO,{state:'live',checked_at:stamp(NOW-M)})]);const before=await states();
   assert.equal(await cup(KAMITO),'live');assert.deepEqual(await states(),before);
   for(const [checked,expected] of [[stamp(NOW-20*M+1),'live'],[stamp(NOW-20*M),'opened']]){
    await update('external_streamer_live_state',{checked_at:checked,cup_window_day:null,cup_window_until:null},KW);assert.equal(await cup(KAMITO),expected,checked);
   }
   // Found live inside the granted window: a replay reports live; live with no check time is not evidence.
   await update('external_streamer_live_state',{checked_at:stamp(NOW)},KW);assert.equal(await cup(KAMITO),'live');
   await update('external_streamer_live_state',{checked_at:null,cup_window_day:null,cup_window_until:null},KW);assert.equal(await cup(KAMITO),'opened');
  });

  await t.test('cup-start (0118) refuses invalid input and a disabled control before reading the schedule',async()=>{
   await reset({people:[kamito(),deppy(),person(20)],cup:[KAMITO,DEPPY],windows:[OPEN]});
   for(const args of [[KAMITO,[]],[KAMITO,Array.from({length:17},(_,i)=>'slug-'+i)],[KAMITO,['yakumo-beni'],''],[KAMITO,['yakumo-beni'],'C'.repeat(257)],[KAMITO,['yakumo-beni'],'😀'.repeat(257)],[KAMITO,['yakumo-beni'],CUP,'twitch'],
    [KAMITO,['yakumo-beni'],CUP,'YouTube'],[KAMITO,['yakumo-beni'],CUP,null],[null,['yakumo-beni']],[KAMITO,null],[KAMITO,['yakumo-beni'],null]])assert.equal(await cup(...args),'invalid',JSON.stringify(args));
   assert.deepEqual(await states(),[]);
   // Sixteen hosts (a null among them) and 256 characters (code points, not UTF-16 units) are within bounds.
   assert.equal(await cup(KAMITO,[null,...Array.from({length:14},(_,i)=>'slug-'+i),'yakumo-beni']),'opened');
   assert.equal(await cup(DEPPY,['yakumo-beni'],'😀'.repeat(256)),'opened');
   // The disabled check precedes validation; a missing control row is a disabled control.
   const granted=await states();await update('external_live_control',{enabled:false},'id=true');
   assert.equal(await cup(KAMITO),'disabled');assert.equal(await cup(KAMITO,[]),'disabled');assert.equal(await cup(id(20)),'disabled');
   await pg.exec('DELETE FROM external_live_control');await d1.prepare('DELETE FROM public__external_live_control').run();assert.equal(await cup(KAMITO),'disabled');assert.deepEqual(await states(),granted);
  });

  await t.test('cup-start (0118) reads the identity as PostgreSQL\'s ::uuid does: braces, no hyphens and hyphens after any four digits name the same person; anything else throws in both',async()=>{
   await reset({people:[kamito(),deppy()],cup:[KAMITO,DEPPY],windows:[OPEN]});
   const bare=KAMITO.replaceAll('-','');
   assert.equal(await cup('{'+KAMITO+'}'),'opened');assert.equal((await states())[0].external_streamer_id,KAMITO);
   for(const spelling of [bare,'{'+bare.toUpperCase()+'}',bare.replace(/(.{4})(?!$)/g,'$1-')])assert.equal(await cup(spelling),'opened',spelling);
   assert.equal(await cup(DEPPY.replaceAll('-','').toUpperCase(),NINE),'opened');
   const granted=await states();assert.deepEqual(granted.map(x=>x.external_streamer_id).sort(),[DEPPY,KAMITO].sort());
   for(const spelling of ['{'+KAMITO,KAMITO+'}','('+KAMITO+')',bare+'0',bare.slice(1),'-'+bare,bare+'-',KAMITO.replace('-','--'),'kamito','']){
    await assert.rejects(pgCup(spelling,'youtube',['yakumo-beni'],CUP),/invalid input syntax for type uuid/,spelling);
    meter();await assert.rejects(cupStore.cupStart(spelling,'youtube',['yakumo-beni'],CUP),/invalid input syntax for type uuid/,spelling);assert.equal(calls,0,spelling);
   }
   assert.deepEqual(await states(),granted);
  });

  await t.test('cup-start (0118) grants exactly the window, keeps larger demand, never moves a leased or backing-off deadline, pulls in only a three-minute candidate inside the window, and never reopens a day',async()=>{
   const cases=[
    [{event_until:stamp(NOW+2*H),wanted_until:stamp(NOW+2*H),last_attempt_at:stamp(NOW-M)},{event_until:stamp(NOW+2*H),wanted_until:stamp(NOW+2*H),next_check_at:stamp(NOW+2*M),cup_window_until:W},'opened'],
    [{lease_token:id(999),lease_until:stamp(NOW+3*M),last_attempt_at:stamp(NOW)},{next_check_at:stamp(NOW+20*M),event_until:W,wanted_until:W,lease_token:id(999)},'opened'],
    [{failures:2,last_attempt_at:stamp(NOW-H)},{next_check_at:stamp(NOW+20*M),event_until:W,wanted_until:W,failures:'2'},'opened'],
    [{last_attempt_at:stamp(NOW+41*M),next_check_at:stamp(NOW+H)},{next_check_at:stamp(NOW+H),wanted_until:W},'opened'],
    [{last_attempt_at:stamp(NOW+41*M-1),next_check_at:stamp(NOW+H)},{next_check_at:stamp(NOW+44*M-1),wanted_until:W},'opened'],
    [{last_attempt_at:stamp(NOW-3*M),next_check_at:stamp(NOW-M)},{next_check_at:stamp(NOW-M),wanted_until:W},'opened'],
    [{cup_window_day:'2026-09-28',cup_window_until:stamp(NOW-H)},{cup_window_day:TODAY,cup_window_until:W},'opened'],
    [{cup_window_day:'2026-09-30',cup_window_until:stamp(NOW-H)},{cup_window_day:'2026-09-30',cup_window_until:stamp(NOW-H)},'closed'],
    [{cup_window_day:TODAY,cup_window_until:stamp(NOW-M)},{cup_window_day:TODAY,cup_window_until:stamp(NOW-M)},'closed'],
    [{cup_window_day:TODAY,cup_window_until:stamp(NOW+H)},{cup_window_until:stamp(NOW+H),wanted_until:stamp(NOW-H)},'opened'],
   ];
   for(const [values,expected,outcome] of cases){
    await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN],queue:[own(KAMITO,values)]});
    assert.equal(await cup(KAMITO),outcome,JSON.stringify(values));
    const [row]=await states();for(const [key,value] of Object.entries(expected))assert.equal(row[key],value,key+' '+JSON.stringify(values));
   }
   // A window that has already ended is closed, never granted, and creates no row.
   await reset({people:[kamito()],cup:[KAMITO],windows:[slot(NOW-45*M,NOW)]});
   assert.equal(await cup(KAMITO),'closed');assert.deepEqual(await states(),[]);
  });

  await t.test('a last attempt whose three-minute candidate passes year 9999, which PostgreSQL still represents, is outside every window: the hint, the opener and the cadence leave the deadline and the demand as written',async()=>{
   // SQLite's date functions stop at 9999-12-31; the candidate is 10000-01-01T00:00:30Z in the source, never now.
   const LAST='9999-12-31T23:57:30.000000Z';
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN],queue:[own(KAMITO,{last_attempt_at:LAST})]});
   assert.equal(await cup(KAMITO),'opened');
   assert.deepEqual(pick((await states())[0],'next_check_at','cup_window_until','wanted_until'),[stamp(NOW+20*M),W,W]);
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN],queue:[own(KAMITO,{last_attempt_at:LAST})]});
   assert.equal(Number((await pg.query('SELECT public.open_external_live_cup_windows() AS n')).rows[0].n),1);
   assert.equal((await r.cupModule.createD1ExternalLiveCupWindows(binding).openCupWindows()).granted,1);
   assert.equal((await states())[0].next_check_at,stamp(NOW+20*M));
   // A later write on the granted row: neither the deadline nor the demand is pulled in.
   await update('external_streamer_live_state',{last_attempt_at:LAST,next_check_at:stamp(NOW+H),wanted_until:stamp(NOW+M)},KW);
   assert.deepEqual(pick((await states())[0],'next_check_at','wanted_until'),[stamp(NOW+H),stamp(NOW+M)]);
  });

  await t.test('a NUL in the pattern, the platform or a host slug is refused before any command, as PostgreSQL refuses the text argument before the function runs',async()=>{
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN]});
   for(const [platform,slugs,pattern] of [['youtube',['yakumo-beni'],'CR\u0000*'],['youtube',['yakumo-\u0000beni'],CUP],['you\u0000tube',['yakumo-beni'],CUP],['youtube',[null,'\u0000'],CUP]]){
    const args=JSON.stringify({platform,slugs,pattern});
    await assert.rejects(()=>pgCup(KAMITO,platform,slugs,pattern),undefined,args);
    meter();await assert.rejects(()=>cupStore.cupStart(KAMITO,platform,slugs,pattern),/Invalid cup-start input/,args);assert.equal(calls,0,args);
   }
   assert.deepEqual(await states(),[]);
  });

  await t.test('the hint and the worker\'s opener grant the same window: whichever runs first, the other replays it unchanged',async()=>{
   const openBoth=async()=>{const p=Number((await pg.query('SELECT public.open_external_live_cup_windows() AS n')).rows[0].n),d=await r.cupModule.createD1ExternalLiveCupWindows(binding).openCupWindows();assert.equal(d.granted,p);assert.equal(d.open,true);return p;};
   for(const order of ['opener','hint']){
    await reset({people:[kamito(),deppy()],cup:[KAMITO,DEPPY],windows:[OPEN]});
    if(order==='opener'){assert.equal(await openBoth(),2);const opened=await states();assert.equal(await cup(KAMITO),'opened');assert.deepEqual(await states(),opened);}
    else{assert.equal(await cup(KAMITO),'opened');const granted=await states();assert.equal(await openBoth(),1);assert.deepEqual((await states()).filter(x=>x.external_streamer_id===KAMITO),granted);}
   }
  });

  await t.test('inside a window every writer gets the three-minute cadence only while it lands before the end, and the window keeps its demand',async()=>{
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN]});
   assert.equal(await cup(KAMITO),'opened');
   const finish=values=>update('external_streamer_live_state',{lease_token:null,lease_until:null,state:'offline',failures:0,next_check_at:stamp(NOW+H),...values},KW);
   const row=async()=>(await states())[0];
   await clockAt(NOW+M);await finish({last_attempt_at:stamp(NOW+M)});assert.equal((await row()).next_check_at,stamp(NOW+4*M));
   // The candidate would land after a window ending in 150 seconds: the writer's deadline stands.
   await update('external_streamer_live_state',{cup_window_until:stamp(NOW+M+150_000)},KW);await finish({last_attempt_at:stamp(NOW+M)});assert.equal((await row()).next_check_at,stamp(NOW+H));
   // The last attempt was 150 seconds ago: thirty seconds from now is still inside.
   await finish({last_attempt_at:stamp(NOW+M-150_000)});assert.equal((await row()).next_check_at,stamp(NOW+M+30_000));
   await update('external_streamer_live_state',{cup_window_until:W},KW);
   // A backoff, a lease or fresh live evidence leave the writer's row exactly as written.
   for(const values of [{failures:1},{lease_token:id(998),lease_until:stamp(NOW+4*M)},{state:'live',checked_at:stamp(NOW+M)},{state:'live',checked_at:stamp(NOW-19*M+1)}]){
    await finish({last_attempt_at:stamp(NOW),next_check_at:stamp(NOW+20*M),wanted_until:stamp(NOW+M),...values});const after=await row();assert.deepEqual([after.next_check_at,after.wanted_until],[stamp(NOW+20*M),stamp(NOW+M)],JSON.stringify(values));
   }
   // Live evidence older than twenty minutes is not fresh: the cadence and the window's demand return.
   await finish({last_attempt_at:stamp(NOW),state:'live',checked_at:stamp(NOW-19*M),wanted_until:stamp(NOW+M)});assert.deepEqual(pick(await row(),'next_check_at','wanted_until'),[stamp(NOW+3*M),W]);
   // A viewer claim's finish cuts its demand to now; the window's demand survives it.
   await finish({last_attempt_at:stamp(NOW+M),wanted_until:stamp(NOW+M)});assert.deepEqual(pick(await row(),'next_check_at','wanted_until','event_until'),[stamp(NOW+4*M),W,W]);
   // Any other write inside the window, even one that names no schedule column, pulls a later deadline in.
   await update('external_streamer_live_state',{lease_token:id(997),lease_until:stamp(NOW+4*M),next_check_at:stamp(NOW+H)},KW);assert.equal((await row()).next_check_at,stamp(NOW+H));
   await update('external_streamer_live_state',{lease_token:null,lease_until:null},KW);assert.equal((await row()).next_check_at,stamp(NOW+4*M));
   await update('external_streamer_live_state',{revision:'7'},KW);assert.equal((await row()).next_check_at,stamp(NOW+4*M));
   // Viewer interest inside the window is admitted by the same trigger.
   await clockAt(NOW+25*M);tick();assert.equal((await source(()=>r.original.requestExternalLiveInterest(KAMITO,'youtube'))).status,'queued');tick();assert.equal((await native(()=>r.current.requestExternalLiveInterest(KAMITO,'youtube'))).status,'queued');await states();
   // At the window's end the writer's cadence is its own again.
   await clockAt(NOW+44*M);await finish({last_attempt_at:stamp(NOW+44*M),wanted_until:stamp(NOW+44*M)});assert.deepEqual(pick(await row(),'next_check_at','wanted_until'),[stamp(NOW+H),stamp(NOW+44*M)]);
  });

  // Bounded difference (docs/d1-migration-attestations.md, 0117 item 4, unchanged by 0118): the source's BEFORE trigger repairs an
  // update that writes NULL demand or deadline inside a window; D1's NOT NULL refuses it before the AFTER trigger runs. No
  // application writer sets either column to NULL, and outside a window PostgreSQL refuses too.
  await t.test('inside a window an update writing NULL demand or deadline is refused and changes nothing (the source repairs it)',async()=>{
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN]});
   assert.equal(await cup(KAMITO),'opened');const before=await states();
   for(const [column,repaired] of [['wanted_until',W],['next_check_at',stamp(NOW)]]){
    await assert.rejects(d1.prepare(`UPDATE public__external_streamer_live_state SET ${column}=NULL WHERE ${KW}`).run(),/NOT NULL constraint failed/,column);
    assert.deepEqual(await states(),before,column+': the row is unchanged');
    await pg.exec('BEGIN');
    try{await pg.query(`UPDATE external_streamer_live_state SET ${column}=NULL WHERE ${KW}`);assert.equal((await pg.query(`SELECT to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM external_streamer_live_state WHERE ${KW}`)).rows[0].v,repaired,column);}
    finally{await pg.exec('ROLLBACK');}
   }
   // Outside a window both refuse.
   await update('external_streamer_live_state',{cup_window_until:stamp(NOW-M)},KW);
   for(const column of ['wanted_until','next_check_at']){
    await assert.rejects(d1.prepare(`UPDATE public__external_streamer_live_state SET ${column}=NULL WHERE ${KW}`).run(),/NOT NULL constraint failed/,column);
    await assert.rejects(pg.query(`UPDATE external_streamer_live_state SET ${column}=NULL WHERE ${KW}`),/null value in column/,column);
   }
   assert.equal((await states())[0].cup_window_until,stamp(NOW-M));
  });

  // Item 5 of the 0118 attestation (docs/d1-migration-attestations.md): extending the owner-accepted clock-resolution
  // deviation to 0118 is proposed and pending a decision (2026-10-03). D1 has no sub-millisecond
  // clock, so no exact port exists; these cases pin a known deviation, they do not drive a fix. At the true instant
  // 12:00:00.000500Z the source's now() is that instant, while D1's 'now' reads only the whole millisecond,
  // 12:00:00.000Z: each backend gets its own fixture clock. Only a stored timestamp with sub-millisecond digits can fall
  // between the two (a schedule row or live evidence PostgreSQL's clock wrote before a copy); D1 writes whole milliseconds.
  await t.test('accepted deviation, clock resolution (0118): inside the sub-millisecond D1 cannot see, the window\'s opening, its end and the fresh-live boundary answer and write differently; a whole millisecond later, or with whole-millisecond stamps, both agree',async()=>{
   const TRUE_AT='2026-09-29T12:00:00.000500Z',D1_AT='2026-09-29T12:00:00.000000Z',LATER='2026-09-29T12:00:00.001000Z';
   const clocks=async(source,nativeAt)=>{await pg.query('UPDATE fixture_clock SET stamp=$1',[source]);await d1.prepare('UPDATE fixture_clock SET stamp=? WHERE id=1').bind(nativeAt).run();};
   /** Each backend answers on its own clock; nothing here requires them to agree. */
   const both=async()=>{
    const source=await pgCup(KAMITO,'youtube',['yakumo-beni'],CUP);meter();const native=await cupStore.cupStart(KAMITO,'youtube',['yakumo-beni'],CUP);
    assert.equal(calls,1);assert.equal(f.pgCalls,0);assert.equal(await cupCommands(),0);return {source,native,rows:await stateRows()};
   };
   const GRANT=['cup_window_day','cup_window_until','event_until','wanted_until','requested_at','next_check_at','state','checked_at','account_key'];
   const grant=row=>Object.fromEntries(GRANT.map(k=>[k,row[k]]));

   // A. Window end: today's window closes at 12:00:00.000250Z, after D1's stamp and before the true instant.
   const A=slot('2026-09-29T11:15:00.000250Z','2026-09-29T12:00:00.000250Z'),W_A='2026-09-29T12:00:00.000250Z';
   await reset({people:[kamito()],cup:[KAMITO],windows:[A]});await clocks(TRUE_AT,D1_AT);
   const a=await both();
   assert.equal(a.source,'closed','source: the window has ended');assert.deepEqual(a.rows.source,[],'source: no queue row');
   assert.equal(a.native,'opened','native (deviation, decision pending): the window is still open');assert.equal(a.rows.native.length,1);
   assert.deepEqual(grant(a.rows.native[0]),{cup_window_day:TODAY,cup_window_until:W_A,event_until:W_A,wanted_until:W_A,requested_at:D1_AT,next_check_at:D1_AT,state:'checking',checked_at:null,account_key:'UCgYCMluaLpERsyNXlPOvBtA'},'native: a new row granted the day and a window that ends 0.25 ms later');
   // A whole millisecond later both answer closed; the rows stay different (native keeps its granted row, the source has none).
   const grantedA=a.rows.native;await clocks(LATER,LATER);
   const a2=await both();assert.deepEqual([a2.source,a2.native],['closed','closed']);assert.deepEqual(a2.rows,{source:[],native:grantedA});
   // Controls: the same window asked a whole millisecond later, and a whole-millisecond end asked at the split instant, agree.
   await reset({people:[kamito()],cup:[KAMITO],windows:[A]});await clocks(LATER,LATER);assert.equal(await cup(KAMITO),'closed');assert.deepEqual(await states(),[]);
   await reset({people:[kamito()],cup:[KAMITO],windows:[slot('2026-09-29T11:15:00.000000Z','2026-09-29T12:00:00.000000Z')]});await clocks(TRUE_AT,D1_AT);assert.equal(await cup(KAMITO),'closed');assert.deepEqual(await states(),[]);

   // B. Window opening: today's window opens at 12:00:00.000250Z, open for the source and not yet for D1.
   const B=slot('2026-09-29T12:00:00.000250Z','2026-09-29T12:45:00.000250Z'),W_B='2026-09-29T12:45:00.000250Z';
   await reset({people:[kamito()],cup:[KAMITO],windows:[B]});await clocks(TRUE_AT,D1_AT);
   const b=await both();
   assert.equal(b.source,'opened','source: the window has opened');
   assert.deepEqual(grant(b.rows.source[0]),{cup_window_day:TODAY,cup_window_until:W_B,event_until:W_B,wanted_until:W_B,requested_at:TRUE_AT,next_check_at:TRUE_AT,state:'checking',checked_at:null,account_key:'UCgYCMluaLpERsyNXlPOvBtA'});
   assert.equal(b.native,'none','native (deviation, decision pending): the window has not opened');assert.deepEqual(b.rows.native,[],'native: nothing written');
   // A whole millisecond later native grants the same window and the source replays it: the rows differ only in each backend's own grant instant.
   await clocks(LATER,LATER);
   const b2=await both();assert.deepEqual([b2.source,b2.native],['opened','opened']);
   assert.deepEqual({...b2.rows.native[0],requested_at:null,next_check_at:null},{...b2.rows.source[0],requested_at:null,next_check_at:null});
   assert.deepEqual(pick(b2.rows.source[0],'requested_at','next_check_at'),[TRUE_AT,TRUE_AT]);assert.deepEqual(pick(b2.rows.native[0],'requested_at','next_check_at'),[LATER,LATER]);
   // Control: a whole-millisecond opening at the split instant agrees.
   await reset({people:[kamito()],cup:[KAMITO],windows:[slot('2026-09-29T12:00:00.000000Z','2026-09-29T12:45:00.000000Z')]});await clocks(TRUE_AT,D1_AT);
   const c0=await both();assert.deepEqual([c0.source,c0.native],['opened','opened']);

   // C. Fresh-live boundary: live evidence checked at 11:40:00.000250Z is twenty minutes and 0.25 ms old for the source
   // (stale: it grants) and under twenty minutes for D1 (fresh: it answers live and writes nothing).
   const CHECKED='2026-09-29T11:40:00.000250Z';
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN],queue:[own(KAMITO,{state:'live',checked_at:CHECKED})]});const seeded=await states();await clocks(TRUE_AT,D1_AT);
   const c=await both();
   assert.equal(c.source,'opened','source: the evidence is stale, the window is granted');
   assert.deepEqual(grant(c.rows.source[0]),{cup_window_day:TODAY,cup_window_until:W,event_until:W,wanted_until:W,requested_at:stamp(NOW-H),next_check_at:TRUE_AT,state:'live',checked_at:CHECKED,account_key:'UCgYCMluaLpERsyNXlPOvBtA'});
   assert.equal(c.native,'live','native (deviation, decision pending): the evidence is still fresh');assert.deepEqual(c.rows.native,seeded,'native: nothing written');
   await clocks(LATER,LATER);
   const c2=await both();assert.deepEqual([c2.source,c2.native],['opened','opened']);
   assert.deepEqual({...c2.rows.native[0],next_check_at:null},{...c2.rows.source[0],next_check_at:null});assert.deepEqual([c2.rows.source[0].next_check_at,c2.rows.native[0].next_check_at],[TRUE_AT,LATER]);
   // Controls: whole-millisecond evidence at the split instant is stale for both.
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN],queue:[own(KAMITO,{state:'live',checked_at:'2026-09-29T11:40:00.000000Z'})]});await clocks(TRUE_AT,D1_AT);
   const d=await both();assert.deepEqual([d.source,d.native],['opened','opened']);
   assert.deepEqual({...d.rows.native[0],next_check_at:null},{...d.rows.source[0],next_check_at:null});assert.deepEqual([d.rows.source[0].next_check_at,d.rows.native[0].next_check_at],[TRUE_AT,D1_AT]);
  });

  const hinted=async(person,platform='youtube')=>{
   tick();const expected=await source(()=>r.cupSource.requestExternalLiveInterest(person,platform,undefined,{kind:'cup-start'}));meter();
   const actual=await native(()=>r.current.requestExternalLiveInterest(person,platform,undefined,{kind:'cup-start'}));
   assert.deepEqual(actual,expected,person+' '+platform);assert.equal(f.pgCalls,0);assert.ok(calls<=2,'hinted round trips '+calls);assert.equal(await cupCommands(),0);await states();return actual;
  };
  await t.test('a cup-start hint through the web request reports the same outcome as PostgreSQL and falls through to ordinary interest unless it opened a window',async()=>{
   await reset({people:[kamito(),deppy(),person(20,{platform:'youtube',platform_channel_id:'UC'+'z'.repeat(22)})],cup:[DEPPY],windows:[OPEN]});
   assert.deepEqual(await hinted(DEPPY),{status:'queued',retryAfterSeconds:1200,early:'opened'});assert.equal(calls,2);
   assert.deepEqual(await hinted(DEPPY),{status:'queued',retryAfterSeconds:1200,early:'opened'});
   // Kamito is not on this schedule's account list: ignored, and the hint is the ordinary viewer floor.
   assert.deepEqual(await hinted(KAMITO),{status:'queued',retryAfterSeconds:1200,early:'ignored'});assert.equal((await states()).find(x=>x.external_streamer_id===KAMITO).cup_window_until,null);
   assert.deepEqual(await hinted(KAMITO),{status:'queued',retryAfterSeconds:1200,early:'ignored'});
   // Only YouTube POVs, and only the roster's, carry the hint.
   assert.equal(await hinted(DEPPY,'twitch'),null);assert.deepEqual(await hinted(id(20)),{status:'queued',retryAfterSeconds:1200});
   // The window has ended: closed, and the hint falls through to ordinary interest in the same admission.
   await clockAt(NOW+44*M);assert.deepEqual(await hinted(DEPPY),{status:'queued',retryAfterSeconds:1200,early:'closed'});
   assert.equal((await states()).find(x=>x.external_streamer_id===DEPPY).wanted_until,stamp(NOW+64*M));
   await update('external_live_control',{enabled:false},'id=true');assert.deepEqual(await hinted(DEPPY),{status:'unavailable',retryAfterSeconds:60,early:'disabled'});
  });

  await t.test('none, live, ignored and recently checked hints fall through on the ordinary floor exactly as PostgreSQL does',async()=>{
   await reset({people:[kamito(),deppy()],cup:[KAMITO,DEPPY],windows:[OPEN],queue:[own(KAMITO,{state:'live',checked_at:stamp(NOW-M)}),own(DEPPY,{account_key:'UColdAccount'})]});
   assert.equal((await hinted(KAMITO)).early,'live');assert.equal((await hinted(DEPPY)).early,'ignored');
   await reset({people:[kamito(),deppy()],cup:[KAMITO],windows:[slot(NOW+M,NOW+46*M)],queue:[own(KAMITO,{checked_at:stamp(NOW-M),requested_at:stamp(NOW-M)})]});
   const before=await states();const reply=await hinted(KAMITO);assert.deepEqual([reply.early,reply.status],['none','deferred']);assert.deepEqual(await states(),before);
   assert.deepEqual(await hinted(DEPPY),{status:'queued',retryAfterSeconds:1200,early:'none'});
   await reset({people:[kamito({review_status:'pending'})],cup:[KAMITO],windows:[OPEN]});assert.equal(await hinted(KAMITO),null);
  });

  await t.test('the current module keeps the released PostgreSQL cup-start path, and the POST handler answers alike',async()=>{
   for(const person of [DEPPY,KAMITO]){
    await reset({people:[kamito(),deppy()],cup:[DEPPY],windows:[OPEN]});tick();const frozen=await source(()=>r.cupSource.requestExternalLiveInterest(person,'youtube',undefined,{kind:'cup-start'}));const frozenRows=await pg.query('SELECT * FROM external_streamer_live_state');
    await reset({people:[kamito(),deppy()],cup:[DEPPY],windows:[OPEN]});tick();assert.deepEqual(await source(()=>r.current.requestExternalLiveInterest(person,'youtube',db,{kind:'cup-start'})),frozen);assert.deepEqual((await pg.query('SELECT * FROM external_streamer_live_state')).rows,frozenRows.rows);
   }
   const post=async(person,platform)=>{const response=await r.route.POST(new Request('https://test.invalid/api/external-live?reason=cup-start',{method:'POST',headers:{origin:'https://test.invalid'}}),{params:Promise.resolve({streamerId:person,platform})});return{status:response.status,cache:response.headers.get('cache-control'),retry:response.headers.get('retry-after'),body:await response.text()};};
   await reset({people:[kamito(),deppy()],cup:[DEPPY],windows:[OPEN]});
   for(const [person,status] of [[DEPPY,202],[DEPPY,202],[KAMITO,202],[id(999),404]]){tick();const expected=await source(()=>post(person,'youtube'));meter();const actual=await native(()=>post(person,'youtube'));assert.deepEqual(actual,expected);assert.equal(actual.status,status);assert.equal(f.pgCalls,0);await states();}
   assert.match((await native(async()=>{tick();return post(DEPPY,'youtube');})).body,/"early":"opened"/);
  });

  await t.test('a lost, expired or failed cup-start command is never retried and leaves no grant behind; a malformed command is refused',async()=>{
   await reset({people:[kamito()],cup:[KAMITO],windows:[OPEN]});
   meter();hook={after:(n,rows)=>{if(n===1)throw Error('lost cup-start acknowledgement');return rows;}};await assert.rejects(cupStore.cupStart(KAMITO,'youtube',['yakumo-beni'],CUP),/lost cup-start acknowledgement/);assert.equal(calls,1);
   assert.equal((await d1.prepare('SELECT cup_window_day FROM public__external_streamer_live_state').first()).cup_window_day,TODAY,'a committed grant whose reply is lost stays granted');
   await d1.prepare('DELETE FROM public__external_streamer_live_state').run();
   for(const corrupt of [rows=>rows.map((x,i)=>i===1?{...x,results:[{...x.results[0],request_id:'wrong'}]}:x),rows=>rows.map((x,i)=>i===1?{...x,results:[{...x.results[0],outcome:'promoted'}]}:x),rows=>rows.slice(0,2),rows=>rows.map((x,i)=>i===2?{...x,success:false}:x)]){
    meter();hook={after:(n,rows)=>n===1?corrupt(rows):rows};await assert.rejects(cupStore.cupStart(KAMITO,'youtube',['yakumo-beni'],CUP),/acknowledgement|outcome/i);assert.equal(calls,1);await d1.prepare('DELETE FROM public__external_streamer_live_state').run();
   }
   meter();late=true;await assert.rejects(cupStore.cupStart(KAMITO,'youtube',['yakumo-beni'],CUP),/expired/i);assert.equal(calls,1);
   assert.equal((await d1.prepare('SELECT count(*) AS n FROM public__external_streamer_live_state').first()).n,0,'an expired command rolls its grant back');assert.equal(await cupCommands(),0);
   // A hint whose command is lost is not retried and does not fall through a second time.
   tick();meter();hook={after:(n,rows)=>{if(n===1)throw Error('lost hinted acknowledgement');return rows;}};
   await assert.rejects(native(()=>r.current.requestExternalLiveInterest(KAMITO,'youtube',undefined,{kind:'cup-start'})),/lost hinted acknowledgement/);assert.equal(calls,1);assert.equal(f.pgCalls,0);
   // The command refuses a malformed request outright, whatever its caller checked.
   const valid={person:KAMITO,valid:true,viewer:false};
   for(const bad of [{viewer:undefined},{viewer:1},{valid:'true'},{person:'kamito'},{person:null},{person:7},{valid:false,viewer:true},{person:KAMITO.toUpperCase()}]){
    await assert.rejects(d1.prepare("INSERT INTO app_external_live_cup_start(id,request_id,request) VALUES(1,'malformed',?)").bind(JSON.stringify({...valid,...bad})).run(),/invalid external live cup-start command/,JSON.stringify(bad));
   }
   assert.equal(await cupCommands(),0);
  });

  await t.test('5,000 unrelated identities, queue rows and broadcasts do not widen either request',async()=>{
   await reset({people:[person(20,{secondary_platform:'youtube',secondary_channel_id:'UC'+'a'.repeat(22),secondary_handle:'@サブ'})],broadcasts:[broadcast(50,20)],queue:[state(20,{state:'live',current_stream_id:id(50),checked_at:stamp(NOW-M),requested_at:stamp(NOW-20*M)})]});
   await pg.query(`INSERT INTO external_streamer(id,raw_name,display_name,platform,platform_handle,platform_channel_id,review_status)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk'||n,'一括 '||n,'twitch','bulk'||n,'9'||n,'approved' FROM generate_series(1,5000)n`);
   await pg.query(`INSERT INTO external_stream(id,external_streamer_id,platform,platform_video_id,title,status,expires_at)SELECT ('e3000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'twitch','bulk-video-'||n,'配信','live',$1 FROM generate_series(1,5000)n`,[stamp(NOW+H)]);
   await pg.query(`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,state,current_stream_id,checked_at,requested_at,next_check_at,wanted_until)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'twitch','9'||n,'live',('e3000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,$1,$1,$1 FROM generate_series(1,5000)n`,[stamp(NOW-M)]);
   const ns='WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<5000)';
   await d1.prepare(`DELETE FROM public__external_live_control`).run();
   await d1.prepare(`${ns}INSERT INTO public__external_streamer(id,raw_name,display_name,platform,platform_handle,platform_channel_id,review_status)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n),'bulk'||n,'一括 '||n,'twitch','bulk'||n,'9'||n,'approved' FROM ns`).run();
   await d1.prepare(`${ns}INSERT INTO public__external_stream(id,external_streamer_id,platform,platform_video_id,title,status,expires_at)SELECT 'e3000000-0000-4000-8000-'||printf('%012d',n),'e2000000-0000-4000-8000-'||printf('%012d',n),'twitch','bulk-video-'||n,'配信','live',? FROM ns`).bind(stamp(NOW+H)).run();
   await d1.prepare(`${ns}INSERT INTO public__external_streamer_live_state(external_streamer_id,platform,account_key,state,current_stream_id,checked_at,requested_at,next_check_at,wanted_until)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n),'twitch','9'||n,'live','e3000000-0000-4000-8000-'||printf('%012d',n),?1,?1,?1,?1 FROM ns`).bind(stamp(NOW-M)).run();
   await d1.prepare(`INSERT INTO public__external_live_control(id,enabled,twitch_day,twitch_requests)VALUES(1,1,'2026-09-29',0)`).run();
   for(const [person,platform]of [[id(20),'twitch'],[id(20),'youtube'],['e2000000-0000-4000-8000-000000002500','twitch'],[id(999),'twitch']]){const result=await snapshot(person,platform);assert.equal(calls,1);assert.ok(reads<=16,'snapshot rows read '+reads);assert.ok(bytes<4096);t.diagnostic(JSON.stringify({case:'snapshot among5000',platform,found:result!==null,calls,rows_read:reads,rows_written:writes,bytes}));}
   for(const [person,platform]of [[id(20),'twitch'],[id(20),'youtube'],['e2000000-0000-4000-8000-000000002500','twitch'],[id(999),'twitch']]){const result=await interest(person,platform);assert.equal(calls,2);assert.ok(reads<=64,'interest rows read '+reads);assert.ok(writes<=12,'interest rows written '+writes);assert.ok(bytes<4096);t.diagnostic(JSON.stringify({case:'interest among5000',platform,status:result?.status??null,calls,rows_read:reads,rows_written:writes,bytes}));}
   // Every statement this slice sends is planned through a key or an index.
   let planned=0;for(const [sql,params]of seen){if(!/^\s*(SELECT|WITH)\b/i.test(sql))continue;planned++;const plan=(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(x=>x.detail);for(const line of plan)assert.ok(!/^SCAN /.test(line)||/^SCAN (CONSTANT ROW|\S+ VIRTUAL TABLE)/.test(line),'unindexed step: '+line+'\n'+sql);assert.ok(plan.some(line=>/USING (INTEGER )?PRIMARY KEY|USING (COVERING )?INDEX/.test(line)),sql);t.diagnostic(JSON.stringify({statement:sql.replace(/\s+/g,' ').trim().slice(0,48),plan:[...new Set(plan)]}));}
   assert.ok(planned>=3,'snapshot, status and command readback statements were planned');
  });

  await t.test('a cup-start among 5,000 scheduled days, 5,000 listed accounts and their 5,000 granted queue rows reads only keyed rows',async()=>{
   await reset({people:[kamito(),deppy()],cup:[KAMITO,DEPPY],windows:[OPEN]});
   const N=5000,ns=count=>`WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<${count})`;
   // Every earlier day has its own 20:00-20:45 JST window.
   await pg.query(`INSERT INTO external_live_cup_schedule(day,opens_at,closes_at)SELECT d,(d+time '11:00')::timestamp AT TIME ZONE 'UTC',(d+time '11:45')::timestamp AT TIME ZONE 'UTC' FROM(SELECT '2026-09-28'::date-n AS d FROM generate_series(0,${N-1})n)x`);
   await d1.prepare(`${ns(N)}INSERT INTO public__external_live_cup_schedule(day,opens_at,closes_at)SELECT date('2026-09-28','-'||(n-1)||' days'),date('2026-09-28','-'||(n-1)||' days')||'T11:00:00.000000Z',date('2026-09-28','-'||(n-1)||' days')||'T11:45:00.000000Z' FROM ns`).run();
   // 5,000 other listed accounts, each already holding today's window.
   await pg.query(`INSERT INTO external_streamer(id,raw_name,display_name,platform,platform_handle,platform_channel_id,review_status)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk'||n,'一括 '||n,'youtube','bulk'||n,'UC'||lpad(n::text,22,'0'),'approved' FROM generate_series(1,${N})n`);
   await pg.query(`INSERT INTO external_live_cup_account(external_streamer_id)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid FROM generate_series(1,${N})n`);
   await pg.query(`INSERT INTO external_streamer_live_state(external_streamer_id,platform,account_key,state,checked_at,requested_at,next_check_at,wanted_until,cup_window_day,cup_window_until)SELECT ('e2000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'youtube','UC'||lpad(n::text,22,'0'),'offline',$1,$1,$1,$2,$3,$2 FROM generate_series(1,${N})n`,[stamp(NOW-M),W,TODAY]);
   await d1.prepare(`${ns(N)}INSERT INTO public__external_streamer(id,raw_name,display_name,platform,platform_handle,platform_channel_id,review_status)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n),'bulk'||n,'一括 '||n,'youtube','bulk'||n,'UC'||printf('%022d',n),'approved' FROM ns`).run();
   await d1.prepare(`${ns(N)}INSERT INTO public__external_live_cup_account(external_streamer_id)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n) FROM ns`).run();
   await d1.prepare(`${ns(N)}INSERT INTO public__external_streamer_live_state(external_streamer_id,platform,account_key,state,checked_at,requested_at,next_check_at,wanted_until,cup_window_day,cup_window_until)SELECT 'e2000000-0000-4000-8000-'||printf('%012d',n),'youtube','UC'||printf('%022d',n),'offline',?1,?1,?1,?2,?3,?2 FROM ns`).bind(stamp(NOW-M),W,TODAY).run();
   await states();
   const per=[];const sum=(rows,key)=>rows.reduce((n,x)=>n+x.meta[key],0);
   const expected=await pgCup(KAMITO,'youtube',['yakumo-beni'],CUP);meter();hook={after:(n,rows)=>{per.push({rows_read:sum(rows,'rows_read'),rows_written:sum(rows,'rows_written')});return rows;}};
   const actual=await cupStore.cupStart(KAMITO,'youtube',['yakumo-beni'],CUP);assert.equal(actual,expected);assert.equal(actual,'opened');await states();
   assert.equal(per.length,1);assert.ok(per[0].rows_read<=200,'cup-start command rows read '+per[0].rows_read);assert.ok(per[0].rows_written<=16,'cup-start command rows written '+per[0].rows_written);
   const hint=await hinted(DEPPY);assert.equal(hint.early,'opened');const after={calls,rows_read:reads,rows_written:writes};
   assert.ok(after.rows_read<=300,'hinted rows read '+after.rows_read);
   t.diagnostic(JSON.stringify({case:'cup-start among 5000 (0118)',command:per[0],hint:after}));
   // The cadence trigger touches only the written row.
   const write=async()=>(await d1.prepare(`UPDATE public__external_streamer_live_state SET next_check_at=?1,last_attempt_at=?2 WHERE ${KW}`).bind(stamp(NOW+H),stamp(NOW)).run()).meta;
   const inside=await write();assert.equal((await d1.prepare(`SELECT next_check_at FROM public__external_streamer_live_state WHERE ${KW}`).first()).next_check_at,stamp(NOW+3*M));
   await d1.prepare(`UPDATE public__external_streamer_live_state SET cup_window_until=NULL WHERE ${KW}`).run();const outside=await write();
   assert.ok(inside.rows_read<=16,'cadence rows read '+inside.rows_read);assert.ok(inside.rows_written<=4,'cadence rows written '+inside.rows_written);
   t.diagnostic(JSON.stringify({case:'cadence trigger among 5000',inside:{rows_read:inside.rows_read,rows_written:inside.rows_written},outside:{rows_read:outside.rows_read,rows_written:outside.rows_written}}));
   // The command's readback is planned through its key.
   let planned=0;for(const [sql,params] of seen){if(!/app_external_live_cup_start/.test(sql)||!/^\s*(SELECT|WITH)\b/i.test(sql))continue;planned++;
    const plan=(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(x=>x.detail);
    for(const line of plan)assert.ok(!/^SCAN /.test(line)||/^SCAN (CONSTANT ROW|\S+ VIRTUAL TABLE)/.test(line),'unindexed step: '+line+'\n'+sql);
    t.diagnostic(JSON.stringify({statement:sql.replace(/\s+/g,' ').trim().slice(0,48),plan:[...new Set(plan)]}));}
   assert.ok(planned>=1,'the command readback was planned');
  });
 }finally{Date.now=realNow;globalThis.fetch=savedFetch;delete globalThis.__externalLiveWeb;if(savedFlag===undefined)delete process.env.EXTERNAL_LIVE_PAGES_ENABLED;else process.env.EXTERNAL_LIVE_PAGES_ENABLED=savedFlag;await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
