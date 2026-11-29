import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const FIXTURE=root+'scripts/d1-migration/fixtures/web-ongoing-events-source.ts';
assert.equal(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex'),'941a9064f84ee09ad7f94879f99ea54eac99a4c6594fc2a5fa610611cb2d40ee');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite');
const NOW='2026-09-29T12:00:00.000000Z',id=n=>'0e000000-0000-4000-8000-'+String(n).padStart(12,'0'),q=s=>'"'+s.replaceAll('"','""')+'"';
const C=n=>id(n),S=n=>id(100+n),E=n=>id(500+n),X=n=>id(700+n),B=n=>id(800+n);

test('ongoing-event multi-views preserve the PostgreSQL source on local workerd D1',{timeout:240000},async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-ongoing-events-'),savedFetch=globalThis.fetch,keys=['EXTERNAL_LIVE_PAGES_ENABLED','NEXT_PHASE'],savedEnv=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 const f=globalThis.__ongoingEvents={pg:null,pgCalls:0,caches:[]};let pg,mf;process.env.EXTERNAL_LIVE_PAGES_ENABLED='0';delete process.env.NEXT_PHASE;
 try{
  globalThis.fetch=async()=>{throw Error('Unadmitted provider request')};
  const bundled=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export * as current from './apps/web/lib/events/ongoing.ts';export * as original from 'source:ongoing';export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';export {withQueryAbort} from './packages/db/src/query-abort.ts';`},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);"},plugins:[{name:'offline',setup(b){
   b.onResolve({filter:/^source:/},a=>({path:a.path,namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},()=>({contents:readFileSync(FIXTURE,'utf8'),loader:'ts',resolveDir:root+'apps/web/lib/events'}));
   const aliases={'@tsukimi/db':'db','@/lib/cached-query':'cache',postgres:'pg'};
   b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({db:`export * from './packages/db/src/index.ts';import {assertPostgresStorageAllowed} from './packages/db/src/native-storage-context.ts';export function getDb(){const f=globalThis.__ongoingEvents;f.pgCalls++;assertPostgresStorageAllowed();if(!f.pg)throw Error('Forbidden PostgreSQL fallback');return f.pg}`,cache:'export function cachedQuery(fn,key,options){globalThis.__ongoingEvents.caches.push({key,options});return fn}',pg:'export default function(){throw Error("Forbidden PostgreSQL connection")}'})[a.path]}));
  }}]});writeFileSync(dir+'/runtime.mjs',bundled.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  // Both modules register the identical cache entry: same key, 30s, `streams` tag.
  assert.deepEqual(f.caches,Array(2).fill({key:['ongoing-event-multi-views'],options:{revalidate:30,tags:['streams']}}));

  pg=new PGlite();await pg.exec(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql AS $$SELECT '${NOW}'::timestamptz$$;SET search_path=public,pg_catalog`);
  for(const en of catalog.enums)await pg.exec('CREATE TYPE '+q(en.name)+' AS ENUM('+en.labels.map(x=>"'"+x+"'").join(',')+')');
  const guard=readFileSync(root+'packages/db/migrations/0100_reject_wrong_kamito_account.sql','utf8'),begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  const tables=['channel','channel_platform_link','stream','stream_event','stream_event_stream','external_streamer','external_stream','external_streamer_live_state','stream_collaborator'];
  for(const name of tables){const table=catalog.tables.find(x=>x.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');}
  const account=readFileSync(root+'packages/db/migrations/0080_external_live_destinations.sql','utf8'),accountStart=account.indexOf('CREATE OR REPLACE FUNCTION public.external_live_accounts');await pg.exec(account.slice(accountStart,account.indexOf('$fn$;',accountStart)+5));
  const pgDb=drizzle(pg),db=new Proxy(pgDb,{get(target,key){if(key==='execute')return async query=>(await target.execute(query)).rows;const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;}});
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'ongoing-events',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'ongoing-events-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB'),fixed=sql=>sql.replaceAll("'now'","'"+NOW+"'");for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(fixed(s.sql)).run();
  let calls=0,reads=0,writes=0,bytes=0,hook=null;const seen=new Map(),raw=new WeakMap(),perCall=[];
  const wrap=(statement,sql,params=[])=>{const w={bind:(...v)=>{assert.ok(v.length<=100);return wrap(statement.bind(...v),sql,v);}};raw.set(w,{statement,sql,params});return w;};
  const binding={prepare:text=>{const sql=fixed(text);assert.ok(Buffer.byteLength(sql)<100_000);return wrap(d1.prepare(sql),sql);},batch:async ss=>{const n=++calls;const rows=await d1.batch(ss.map(s=>raw.get(s).statement));let r0=0;for(let i=0;i<rows.length;i++){r0+=rows[i].meta.rows_read;reads+=rows[i].meta.rows_read;writes+=rows[i].meta.rows_written;const {sql,params}=raw.get(ss[i]);seen.set(sql,params);}const size=Buffer.byteLength(JSON.stringify(rows));bytes+=size;perCall.push({rows_read:r0,rows:rows[0].results.length,bytes:size});return hook?hook(n,rows):rows;}};
  const options={binding,namespace:'ongoing-events-fixture',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3,postingBudget:10000};
  const native=fn=>r.withNativeWebStorage(options,fn),source=async fn=>{f.pg=db;try{return await fn();}finally{f.pg=null;}};
  const meter=()=>{calls=reads=writes=bytes=0;perCall.length=0;f.pgCalls=0;hook=null;};
  const put=async(name,rows)=>{const table=catalog.tables.find(x=>x.name===name);for(const row of rows){const keys=Object.keys(row);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const c=table.columns.find(c=>c.name===k),v=row[k];return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;})).run();}};
  const reset=async()=>{for(const name of [...tables].reverse())await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('TRUNCATE '+tables.join(','));meter();};
  // Three-way: frozen source, the edited module's own PostgreSQL path, native D1.
  const compare=async()=>{const expected=await source(()=>r.original.getOngoingEventMultiViews());assert.deepEqual(await source(()=>r.current.getOngoingEventMultiViews()),expected,'PostgreSQL path changed');meter();const actual=await native(()=>r.current.getOngoingEventMultiViews());assert.deepEqual(actual,expected);assert.equal(f.pgCalls,0);assert.equal(writes,0);return actual;};

  const channel=(n,extra={})=>({id:C(n),slug:'member-'+n,display_name:'メンバー '+n,primary_platform:'youtube',avatar_url:'https://yt3.example/avatar-'+n,is_active:true,review_status:'approved',aliases:[],...extra});
  const link=(n,channelN,extra={})=>({id:id(300+n),channel_id:C(channelN),platform:'youtube',platform_channel_id:'UC-link-'+n,platform_handle:'@member'+channelN,...extra});
  const live=(n,channelN,viewers,start,extra={})=>({id:S(n),channel_id:C(channelN),platform:'youtube',platform_video_id:'video-'+n,title:'配信タイトル '+n,thumbnail_url:'https://i.example/'+n+'.jpg',status:'live',concurrent_viewers:viewers,actual_start_at:start,...extra});
  const event=(n,tag,extra={})=>({id:E(n),slug:'event-'+n,title:'イベント '+n,event_tag:tag,detection_method:'hashtag',...extra});
  const member=(eventN,...streams)=>streams.map(n=>({event_id:E(eventN),stream_id:S(n)}));
  const guest=(n,extra={})=>({id:X(n),raw_name:'guest-raw-'+n,display_name:'ゲスト '+n,platform:'twitch',platform_channel_id:String(7000+n),platform_handle:'guest'+n,avatar_url:'https://static.example/guest-'+n,review_status:'approved',...extra});
  const external=(n,guestN,extra={})=>({id:B(n),external_streamer_id:X(guestN),platform:'twitch',platform_video_id:'guest-video-'+n,title:'ゲスト配信 '+n,thumbnail_url:'https://static.example/thumb-'+n,status:'live',actual_start_at:'2026-09-29T11:00:00.000000Z',expires_at:'2026-09-30T00:00:00.000000Z',...extra});
  const chip=(n,streamN,guestN,extra={})=>({id:id(900+n),stream_id:S(streamN),raw_name:'chip-'+n,external_streamer_id:X(guestN),review_status:'approved',confidence:0.9,...extra});
  const description={ja:'レオカス本番。各チームの視点を同時に。',en:'Finals day: watch every team at once.','zh-Hant':'決賽日：同時觀看各隊視角。','zh-Hans':'决赛日：同时观看各队视角。'};
  const seed=async()=>{
   await put('channel',[...Array.from({length:12},(_,i)=>channel(i+1)),channel(13,{is_active:false}),channel(14,{review_status:'pending'}),channel(16),channel(17)]);
   await put('channel_platform_link',[...[1,2,4,5,7,8,9,10,11,12,13,14,16,17].map(n=>link(n,n)),link(3,3,{platform:'twitch',platform_handle:'member3_tw'}),link(30,3,{platform_handle:'@member3-youtube'}),link(50,5),link(60,6,{platform:'twitch',platform_handle:'wrong-platform'})]);
   await put('stream',[
    live(1,1,500,'2026-09-29T11:00:00.000000Z'),live(2,2,300,'2026-09-29T11:00:00.000000Z'),live(3,3,800,'2026-09-29T11:00:00.000000Z',{platform:'twitch',thumbnail_url:null}),live(4,4,null,'2026-09-29T11:00:00.000000Z'),
    live(5,5,100,'2026-09-29T11:10:00.000000Z'),live(6,6,null,'2026-09-29T11:05:00.000000Z'),live(7,5,50,'2026-09-29T11:30:00.000000Z'),
    live(8,7,100,'2026-09-29T11:10:00.000001Z'),live(10,8,30,'2026-09-29T11:00:00.000000Z'),
    live(11,9,900,'2026-09-29T11:00:00.000000Z'),live(12,10,950,'2026-09-29T11:00:00.000000Z',{is_hidden:true}),
    live(13,11,null,null),live(14,12,990,'2026-09-29T11:00:00.000000Z',{platform:'twitch',platform_video_id:'schedule:abc'}),live(15,12,20,'2026-09-29T11:00:00.000000Z',{platform:'twitch',platform_video_id:'Schedule:ABC'}),
    live(16,13,700,'2026-09-29T11:00:00.000000Z'),live(17,14,600,'2026-09-29T11:00:00.000000Z'),
    live(18,16,10,'2026-09-29T11:00:00.000000Z'),live(19,17,5,'2026-09-29T11:00:00.000000Z'),
    live(20,9,999,'2026-09-29T09:00:00.000000Z',{status:'ended'}),live(21,10,998,null,{status:'scheduled',scheduled_start_at:'2026-09-29T13:00:00.000000Z'}),live(22,1,997,'2026-09-29T11:00:00.000000Z'),
    {id:id(290),channel_id:C(9),platform:'twitch',platform_video_id:'guest-video-5',title:'Roster duplicate',status:'ended',is_hidden:true},
   ]);
   // Insert events in id order: the source sibling read has no ORDER BY.
   await put('stream_event',[
    event(1,'レオカスT1'),event(2,'レオカスT2',{description,banner_hidden:true}),event(3,null,{title:'コラボ',detection_method:'collab_overlap'}),event(4,'ソロT1'),event(5,'ソロT2'),event(6,'Single'),event(7,'Placeholder'),event(8,'Hidden'),event(9,'100%_[x]*T1'),event(10,'100%_[x]*T2'),
    event(11,'レオカスT4'),event(12,'レオカスT5',{starts_at:'2026-10-02T12:00:00.000000Z'}),event(13,'レオカスT6',{starts_at:'2026-10-02T11:59:59.999999Z'}),event(14,'レオカスT7',{ends_at:'2026-09-26T12:00:00.000000Z'}),event(15,'レオカスT8',{ends_at:'2026-09-26T12:00:00.000001Z'}),
    event(16,'レオカスタム'),event(17,'レオカス'),event(18,'xレオカスT1'),event(19,'レオカスT9',{starts_at:'2026-08-01T00:00:00.000000Z',ends_at:'2026-08-30T00:00:00.000000Z'}),event(20,'レオカスt3'),
    event(21,'100%_[x]*T3'),event(22,'a100%_[x]*T9'),event(23,'100%Z[x]*T4'),event(24,'100%_[x]'),event(25,'ソロT10',{starts_at:'2026-09-29T00:00:00.000000Z',ends_at:'2026-09-29T06:00:00.000000Z'}),event(26,'ソ'),
   ]);
   await put('stream_event_stream',[...member(1,1,2,20),...member(2,3,4),...member(3,5,6,7),...member(4,8),...member(5,10),...member(6,11,12),...member(7,13,14,15),...member(8,16,17),...member(9,18),...member(10,19)]);
   await put('external_streamer',[guest(1,{secondary_platform:'youtube',secondary_channel_id:'UC-guest-1',secondary_handle:'@guest1yt'}),guest(2,{display_name:null,raw_name:'ゲストB',platform:'youtube',platform_channel_id:'UC-guest-2',platform_handle:'@guestB'}),guest(3,{review_status:'pending'}),guest(4),guest(5),guest(6),guest(7)]);
   await put('external_stream',[external(1,1,{title:null}),external(2,2,{platform:'youtube',thumbnail_url:null}),external(3,3),external(4,4,{status:'ended'}),external(5,4),external(6,5,{expires_at:NOW}),external(7,6,{actual_start_at:'2026-09-29T10:00:00.000000Z'}),external(8,6),external(9,7),external(10,1,{platform:'youtube',title:'サブ枠'})]);
   await put('external_streamer_live_state',[
    {external_streamer_id:X(1),platform:'twitch',account_key:'7001',current_stream_id:B(1),state:'live',checked_at:'2026-09-29T11:50:00.000000Z'},
    {external_streamer_id:X(2),platform:'youtube',account_key:'UC-guest-2',current_stream_id:B(2),state:'live',checked_at:'2026-09-29T11:50:00.000000Z'},
    {external_streamer_id:X(5),platform:'twitch',account_key:'7005',current_stream_id:B(6),state:'live',checked_at:'2026-09-29T11:50:00.000000Z'},
    {external_streamer_id:X(6),platform:'twitch',account_key:'7006',current_stream_id:B(8),state:'live',checked_at:'2026-09-29T11:35:00.000001Z'},
    {external_streamer_id:X(7),platform:'twitch',account_key:'7007',current_stream_id:B(9),state:'live',checked_at:'2026-09-29T11:35:00.000000Z'},
   ]);
   await put('stream_collaborator',[
    chip(1,1,1,{external_twitch_stream_id:B(1)}),chip(2,3,1,{external_twitch_stream_id:B(1),review_status:'rejected'}),chip(3,5,1,{external_twitch_stream_id:B(1)}),chip(4,1,1,{raw_name:'chip-duplicate',external_twitch_stream_id:B(1)}),
    chip(5,2,2),chip(6,1,3,{external_twitch_stream_id:B(3)}),chip(7,2,4,{external_twitch_stream_id:B(5)}),chip(8,4,5,{external_twitch_stream_id:B(6)}),
    chip(9,6,6,{external_twitch_stream_id:B(8)}),chip(10,11,1,{external_twitch_stream_id:B(1)}),chip(11,15,7,{external_twitch_stream_id:B(9)}),chip(12,18,6,{external_twitch_stream_id:B(7)}),
    {id:id(990),stream_id:S(1),raw_name:'roster partner',matched_channel_id:C(2),review_status:'approved',confidence:0.9},
   ]);
  };

  await t.test('visibility, team folding, roster order, curation and sibling windows match the source in both flag modes',async()=>{
   await seed();
   for(const enabled of ['0','1']){
    process.env.EXTERNAL_LIVE_PAGES_ENABLED=enabled;const result=await compare();assert.equal(calls,3);
    assert.deepEqual(result.map(ev=>[ev.title,ev.eventId,ev.bannerHidden,ev.roster.map(s=>s.id)]),[
     ['レオカス',E(2),true,[S(3),S(1),S(2),S(4)]],['コラボ',E(3),false,[S(5),S(6)]],['イベント 7',E(7),false,[S(15),S(13)]],['ソロ',E(4),false,[S(8),S(10)]],['100%_[x]*',E(9),false,[S(18),S(19)]],
    ]);
    assert.deepEqual(result[0].description,description);assert.deepEqual(result[0].eventIds,[E(2),E(1),E(11),E(13),E(15),E(17)]);assert.deepEqual(result[3].eventIds,[E(4),E(5),E(25)]);assert.deepEqual(result[4].eventIds,[E(9),E(10),E(21)]);assert.deepEqual(result[2].eventIds,[E(7)]);assert.deepEqual(result[1].eventIds,[E(3)]);
    assert.deepEqual(result[0].roster[0],{id:S(3),platform:'twitch',platformVideoId:'video-3',title:'配信タイトル 3',thumbnailUrl:null,concurrentViewers:800,channel:{id:C(3),slug:'member-3',displayName:'メンバー 3',avatarUrl:'https://yt3.example/avatar-3',platformHandle:'member3_tw'}});
    assert.equal(result[1].roster[1].channel.platformHandle,null);assert.equal(result[1].roster[0].channel.platformHandle,'@member5');
    const guests=result.map(ev=>ev.externals.map(x=>x.streamId));
    if(enabled==='0'){assert.deepEqual(guests,[[B(1),B(10),B(2)],[B(1),B(10),B(7),B(8)],[B(9)],[],[B(7),B(8)]]);assert.deepEqual(result[0].externals[0],{streamId:B(1),platform:'twitch',platformVideoId:'guest-video-1',title:'ゲスト 1',thumbnailUrl:'https://static.example/thumb-1',status:'live',displayName:'ゲスト 1',avatarUrl:'https://static.example/guest-1',channelHandle:'guest1'});assert.deepEqual([result[0].externals[1].channelHandle,result[0].externals[2].displayName,result[0].externals[2].channelHandle],['@guest1yt','ゲストB','@guestB']);}
    else assert.deepEqual(guests,[[B(1),B(6)],[B(1),B(8)],[],[],[]]);
    t.diagnostic(JSON.stringify({case:'fixture',external_live_pages:enabled,calls,rows_read:reads,rows_written:writes,bytes,perCall}));
   }
   process.env.EXTERNAL_LIVE_PAGES_ENABLED='0';
  });

  // Staging #1333: a rejected mention row is not a guest link, whatever broadcast it names.
  await t.test('a rejected mention row supplies no guest broadcast to its event in either flag mode',async()=>{
   await reset();await seed();
   await pg.query("UPDATE stream_collaborator SET review_status='rejected' WHERE id=$1",[id(903)]);await d1.prepare("UPDATE public__stream_collaborator SET review_status='rejected' WHERE id=?").bind(id(903)).run();
   for(const enabled of ['0','1']){process.env.EXTERNAL_LIVE_PAGES_ENABLED=enabled;const result=await compare();
    assert.deepEqual(result.find(ev=>ev.eventId===E(3)).externals.map(x=>x.streamId),enabled==='0'?[B(7),B(8)]:[B(8)]);}
   process.env.EXTERNAL_LIVE_PAGES_ENABLED='0';
  });

  await t.test('no live event, single-POV events and untagged groups skip the later reads exactly like the source',async()=>{
   await reset();assert.deepEqual(await compare(),[]);assert.equal(calls,1);
   await put('channel',[channel(1),channel(2),channel(3)]);await put('stream',[live(1,1,5,NOW),live(2,2,4,NOW),live(3,3,3,NOW,{status:'ended'})]);await put('stream_event',[event(1,'Lonely'),event(2,null)]);await put('stream_event_stream',[...member(1,1),...member(2,2,3)]);
   assert.deepEqual(await compare(),[]);assert.equal(calls,1);
   await put('channel',[channel(4)]);await put('stream',[live(4,4,2,NOW)]);await put('stream_event_stream',member(2,4));
   const untagged=await compare();assert.equal(calls,2);assert.deepEqual(untagged.map(ev=>[ev.eventId,ev.eventIds,ev.roster.length,ev.externals]),[[E(2),[E(2)],2,[]]]);
  });

  await t.test('PostgreSQL stays the default outside a native scope',async()=>{
   await reset();await seed();const expected=await source(()=>r.original.getOngoingEventMultiViews());meter();
   assert.deepEqual(await source(()=>r.current.getOngoingEventMultiViews()),expected);assert.equal(f.pgCalls,1);assert.equal(calls,0);
   process.env.NEXT_PHASE='phase-production-build';const saved=process.env.DATABASE_URL;process.env.DATABASE_URL='postgresql://placeholder';
   try{meter();assert.deepEqual(await source(()=>r.current.getOngoingEventMultiViews()),[]);assert.deepEqual(await source(()=>r.original.getOngoingEventMultiViews()),[]);assert.equal(f.pgCalls,0);assert.equal((await native(()=>r.current.getOngoingEventMultiViews())).length,expected.length);assert.equal(calls,3);}
   finally{delete process.env.NEXT_PHASE;if(saved===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=saved;}
  });

  await t.test('an unknown, failed, writing or over-bound receipt on any of the three reads throws once with no retry or fallback',async()=>{
   for(const step of [1,2,3])for(const corrupt of [()=>{throw Error('unknown outcome');},rows=>[{...rows[0],success:false}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_read:null}}],rows=>[{...rows[0],meta:{...rows[0].meta,rows_written:1}}],rows=>[{...rows[0],results:[{pad:'x'.repeat(140000)}]}],rows=>[...rows,...rows]]){
    meter();hook=(n,rows)=>n===step?corrupt(rows):rows;await assert.rejects(native(()=>r.current.getOngoingEventMultiViews()));assert.equal(calls,step);assert.equal(f.pgCalls,0);
   }
   meter();await assert.rejects(native(()=>r.withQueryAbort(AbortSignal.abort(),()=>r.current.getOngoingEventMultiViews())));assert.equal(calls,0);assert.equal(f.pgCalls,0);
  });

  await t.test('30,000 archived event streams, 3,000 tagged events, 5,000 guest chips and an 80-POV live event stay indexed and within the receipt bound',async()=>{
   await reset();await seed();
   await pg.query("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at,actual_end_at,has_archive,concurrent_viewers)SELECT ('0f000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'youtube','bulk-'||n,'配信 '||n,repeat('x',1024),'ended','2026-09-28T10:00:00Z'::timestamptz,'2026-09-28T12:00:00Z'::timestamptz,true,n FROM generate_series(1,30000)n",[C(1)]);
   const ns=max=>`WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<${max})`;
   await d1.prepare(ns(30000)+"INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at,actual_end_at,has_archive,concurrent_viewers)SELECT '0f000000-0000-4000-8000-'||printf('%012d',n),?,'youtube','bulk-'||n,'配信 '||n,printf('%.*c',1024,'x'),'ended','2026-09-28T10:00:00.000000Z','2026-09-28T12:00:00.000000Z',1,n FROM ns").bind(C(1)).run();
   await pg.query("INSERT INTO stream_event(id,slug,title,event_tag,detection_method)SELECT ('0f100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk-event-'||n,'過去イベント '||n,CASE WHEN n%3=0 THEN NULL ELSE 'ばるくT'||n END,'hashtag' FROM generate_series(1,3000)n");
   await d1.prepare(ns(3000)+"INSERT INTO public__stream_event(id,slug,title,event_tag,detection_method)SELECT '0f100000-0000-4000-8000-'||printf('%012d',n),'bulk-event-'||n,'過去イベント '||n,CASE WHEN n%3=0 THEN NULL ELSE 'ばるくT'||n END,'hashtag' FROM ns").run();
   await pg.query("INSERT INTO stream_event_stream(stream_id,event_id)SELECT ('0f000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('0f100000-0000-4000-8000-'||lpad((1+n%3000)::text,12,'0'))::uuid FROM generate_series(1,30000)n");
   await d1.prepare(ns(30000)+"INSERT INTO public__stream_event_stream(stream_id,event_id)SELECT '0f000000-0000-4000-8000-'||printf('%012d',n),'0f100000-0000-4000-8000-'||printf('%012d',1+n%3000) FROM ns").run();
   await pg.query("INSERT INTO external_streamer(id,raw_name,display_name,platform,platform_channel_id,review_status)SELECT ('0f200000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk-guest-'||n,'一括ゲスト '||n,'twitch','8'||n,'approved' FROM generate_series(1,5000)n");
   await d1.prepare(ns(5000)+"INSERT INTO public__external_streamer(id,raw_name,display_name,platform,platform_channel_id,review_status)SELECT '0f200000-0000-4000-8000-'||printf('%012d',n),'bulk-guest-'||n,'一括ゲスト '||n,'twitch','8'||n,'approved' FROM ns").run();
   await pg.query("INSERT INTO external_stream(id,external_streamer_id,platform,platform_video_id,title,status,expires_at)SELECT ('0f300000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('0f200000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'twitch','bulk-guest-video-'||n,'配信','live','2026-09-30T00:00:00Z'::timestamptz FROM generate_series(1,5000)n");
   await d1.prepare(ns(5000)+"INSERT INTO public__external_stream(id,external_streamer_id,platform,platform_video_id,title,status,expires_at)SELECT '0f300000-0000-4000-8000-'||printf('%012d',n),'0f200000-0000-4000-8000-'||printf('%012d',n),'twitch','bulk-guest-video-'||n,'配信','live','2026-09-30T00:00:00.000000Z' FROM ns").run();
   await pg.query("INSERT INTO stream_collaborator(id,stream_id,raw_name,external_streamer_id,review_status,confidence)SELECT ('0f400000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,('0f000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'bulk-chip',('0f200000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'approved',0.9 FROM generate_series(1,5000)n");
   await d1.prepare(ns(5000)+"INSERT INTO public__stream_collaborator(id,stream_id,raw_name,external_streamer_id,review_status,confidence)SELECT '0f400000-0000-4000-8000-'||printf('%012d',n),'0f000000-0000-4000-8000-'||printf('%012d',n),'bulk-chip','0f200000-0000-4000-8000-'||printf('%012d',n),'approved',0.9 FROM ns").run();
   const plans=async()=>{let planned=0;for(const [sql,params]of seen){planned++;const plan=(await d1.prepare('EXPLAIN QUERY PLAN '+sql).bind(...params).all()).results.map(x=>x.detail);t.diagnostic(JSON.stringify({statement:sql.replace(/\s+/g,' ').trim().slice(0,48),plan:[...new Set(plan)]}));for(const line of plan)assert.ok(!/^SCAN /.test(line)||/^SCAN (CONSTANT ROW|\S+ VIRTUAL TABLE|member$|\(subquery-\d+\)$)/.test(line),'unindexed step: '+line+'\n'+sql);assert.ok(plan.some(line=>/USING (INTEGER )?PRIMARY KEY|USING (COVERING )?INDEX/.test(line)),sql);}return planned;};
   for(const enabled of ['1','0']){process.env.EXTERNAL_LIVE_PAGES_ENABLED=enabled;const base=await compare();t.diagnostic(JSON.stringify({case:'fixture among 30000 streams/3000 events/5000 chips',external_live_pages:enabled,calls,rows_read:reads,rows_written:writes,bytes,perCall}));assert.equal(calls,3);assert.equal(base.length,5);assert.ok(reads<600,'rows read '+reads);assert.ok(bytes<32768);}
   assert.equal(await plans(),4);
   // One large curated event: the per-event description must not repeat per POV.
   const long=Object.fromEntries(['ja','en','zh-Hant','zh-Hans'].map(k=>[k,'長い紹介文。'.repeat(40)]));
   await put('channel',Array.from({length:80},(_,i)=>channel(1000+i)));await put('channel_platform_link',Array.from({length:80},(_,i)=>link(1000+i,1000+i)));
   await put('stream',Array.from({length:80},(_,i)=>live(1000+i,1000+i,2000+i,'2026-09-29T10:00:00.000000Z',{title:'【大会本番】'+'視点'.repeat(30)+i})));await put('stream_event',[event(100,'大型大会',{description:long})]);await put('stream_event_stream',member(100,...Array.from({length:80},(_,i)=>1000+i)));
   await put('stream_collaborator',Array.from({length:80},(_,i)=>chip(1000+i,1000+i,1,{external_twitch_stream_id:B(1)})));
   const big=await compare();t.diagnostic(JSON.stringify({case:'80-POV event among 30000 streams/3000 events/5000 chips',calls,rows_read:reads,rows_written:writes,bytes,perCall}));assert.equal(calls,3);assert.equal(big[0].roster.length,80);assert.deepEqual(big[0].description,long);assert.equal(big[0].externals.length,2);assert.ok(reads<3000,'rows read '+reads);assert.ok(perCall.every(call=>call.bytes<131072));
  });
 }finally{globalThis.fetch=savedFetch;delete globalThis.__ongoingEvents;for(const k of keys){if(savedEnv[k]===undefined)delete process.env[k];else process.env[k]=savedEnv[k];}await mf?.dispose();await pg?.close();rmSync(dir,{recursive:true,force:true});}
});
