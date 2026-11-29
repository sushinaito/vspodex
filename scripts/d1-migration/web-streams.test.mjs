import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const fixture=root+'scripts/d1-migration/fixtures/web-streams-source.ts';
assert.equal(createHash('sha256').update(readFileSync(fixture)).digest('hex'),'5ebe332ab79d9ac95099c0a962456c2ff5deae9b1956b199cb597bf00bc2f5f3');
const req=createRequire(new URL('../../packages/db/package.json',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=req('@electric-sql/pglite'),{drizzle}=req('drizzle-orm/pglite');
const id=n=>'ab000000-0000-4000-8000-'+String(n).padStart(12,'0'),NOW='2026-09-29T12:00:00.000000Z',q=s=>'"'+s.replaceAll('"','""')+'"';
test('actual public stream queries preserve frozen PostgreSQL behavior on real local D1',async t=>{
 const dir=mkdtempSync(tmpdir()+'/d1-web-streams-'),savedFetch=globalThis.fetch;let pg,mf,calls=0,reads=0,writes=0,bytes=0,sqlMs=0,comparison={},mutate,after,queries=[];
 const f={pg:null,store:null,selector:null,pgCalls:0,caches:[]};globalThis.__streams=f;
 try{
  globalThis.fetch=async()=>{throw Error('Unadmitted provider request')};
  const built=await tools('esbuild').build({stdin:{resolveDir:root,contents:`export {createD1StreamReadStore} from './apps/web/lib/streams/d1-read-store.ts';export {createPostgresStreamReadStore} from './apps/web/lib/streams/postgres-read-store.ts';export {getStreamReadStore as actualSelector} from './apps/web/lib/streams/read-store.ts';export {withNativeWebStorage} from './apps/web/lib/db/native-web-context.ts';export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';export * as current from './apps/web/lib/streams/queries.ts';export * as original from 'source:streams';export {withQueryAbort} from './packages/db/src/query-abort.ts';`},bundle:true,write:false,format:'esm',platform:'node',tsconfig:root+'apps/web/tsconfig.json',banner:{js:"import {createRequire as fixtureRequire} from 'node:module';const require=fixtureRequire(import.meta.url);const RealDate=globalThis.Date;const Date=class extends RealDate{constructor(...a){super(...(a.length?a:['2026-09-29T12:00:00Z']));}static now(){return 1790683200000;}static [Symbol.hasInstance](x){return x instanceof RealDate;}};"},plugins:[{name:'offline-streams',setup(b){
   b.onResolve({filter:/^source:/},()=>({path:'streams',namespace:'source'}));b.onLoad({filter:/.*/,namespace:'source'},()=>({contents:readFileSync(fixture,'utf8'),resolveDir:root+'apps/web/lib/streams',loader:'ts'}));
   const aliases={'@/lib/streams/read-store':'store','@/lib/cached-query':'cache','@/lib/subtitles/queries':'subtitles','@tsukimi/db':'db',postgres:'pg'};
   b.onResolve({filter:/.*/},a=>aliases[a.path]?{path:aliases[a.path],namespace:'offline'}:null);
   b.onLoad({filter:/.*/,namespace:'offline'},a=>({resolveDir:root,contents:({store:'export function getStreamReadStore(){if(globalThis.__streams.selector)return globalThis.__streams.selector();if(!globalThis.__streams.store)throw Error("Missing clip store");return globalThis.__streams.store}',subtitles:'export async function getSubtitleKeySets(){return {tracks:["youtube:video-10"],jobs:["youtube:video-12"]}}',cache:'export function cachedQuery(fn,key,options){globalThis.__streams.caches.push({key,options});return fn;}',db:`export * from './packages/db/src/index.ts';export function getDb(){const f=globalThis.__streams;f.pgCalls++;if(!f.pg)throw Error('Forbidden PostgreSQL fallback');return f.pg}`,pg:'export default function(){throw Error("Forbidden PostgreSQL connection")}'})[a.path]}));
  }}]});writeFileSync(dir+'/runtime.mjs',built.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  pg=new PGlite();await pg.exec(`CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql AS $$SELECT '${NOW}'::timestamptz$$;SET search_path=public,pg_catalog`);
  for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(x=>"'"+x+"'").join(',')+')');
  const guard=readFileSync(root+'packages/db/migrations/0100_reject_wrong_kamito_account.sql','utf8'),begin=guard.indexOf('CREATE OR REPLACE FUNCTION public.is_blocked_kamito_account_url');await pg.exec(guard.slice(begin,guard.indexOf('$function$;',begin)+11));
  const tables=['channel','channel_platform_link','stream','stream_classification','subtitle_track','subtitle_job_status','stream_collaborator','clip_channel','clip_video','external_streamer','external_stream'];
  for(const name of tables){const table=catalog.tables.find(t=>t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default:''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition.replace(/ NOT VALID$/,''));await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');for(const ix of table.indexes.filter(i=>i.method==='btree'&&!i.primary&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(ix.definition);}
  const actualPg=drizzle(pg),pgDb=new Proxy(actualPg,{get(target,key){if(key==='execute')return async query=>(await target.execute(query)).rows;return Reflect.get(target,key,target);}});const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'web-streams',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'web-streams-local'}}]}),telemetry:{enabled:false}});const d1=await mf.getD1Database('DB');
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll("'now'","'"+NOW+"'")).run();
  const raw=new WeakMap(),wrap=(statement,sql,params=[])=>{const w={bind:(...v)=>wrap(statement.bind(...v),sql,v)};raw.set(w,{statement,sql,params});return w;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll("'now'","'"+NOW+"'")),sql),batch:async ss=>{for(const statement of ss){const {sql,params}=raw.get(statement);for(const match of sql.matchAll(/GLOB\s+\?/g)){const index=(sql.slice(0,match.index).match(/\?/g)??[]).length;if(Buffer.byteLength(String(params[index]))>50)throw Error('Hosted D1 GLOB pattern exceeds50bytes');}}calls++;queries.push(...ss.map(s=>raw.get(s).sql));const values=await d1.batch(ss.map(s=>raw.get(s).statement));for(const row of values){reads+=row.meta.rows_read;writes+=row.meta.rows_written;sqlMs+=Number(row.meta.duration??0);}bytes+=Buffer.byteLength(JSON.stringify(values));await after?.();return mutate?mutate(values):values;}};
  const store=r.createD1StreamReadStore(binding);f.store=store;
  const meter=()=>{calls=reads=writes=bytes=sqlMs=0;queries=[];};
  const put=async(name,rows)=>{const table=catalog.tables.find(t=>t.name===name);for(const row of rows){const keys=Object.keys(row);await pg.query('INSERT INTO '+name+'('+keys.map(q).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',keys.map(k=>row[k]));await d1.prepare('INSERT INTO public__'+name+'('+keys.map(q).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...keys.map(k=>{const c=table.columns.find(c=>c.name===k),v=row[k];return v===null?null:c.type==='boolean'?Number(v):c.type.endsWith('[]')||c.type==='jsonb'?JSON.stringify(v):v;})).run();}};
  const source=async fn=>{f.pg=pgDb;try{return await fn();}finally{f.pg=null;}};
  const compare=async(name,...args)=>{const start=performance.now();const expected=await source(()=>r.original[name](...args));const sourceMs=performance.now()-start;f.pgCalls=0;const nativeStart=performance.now();const actual=await r.current[name](...args);comparison={sourceMs,nativeMs:performance.now()-nativeStart};assert.equal(f.pgCalls,0);assert.deepEqual(actual,expected);return actual;};
  const reset=async()=>{mutate=after=null;for(const name of [...tables].reverse())await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('TRUNCATE '+tables.join(','));f.store=store;f.selector=null;f.pg=null;f.pgCalls=0;meter();};
  const seed=async()=>{
   await put('channel',[{id:id(1),slug:'member-a',display_name:'A',primary_platform:'youtube',review_status:'approved',is_active:true,country:'JP',aliases:['メンバー','Alias'],signature_games:['Apex Legends','ゲームΣ'],birthday:'01-01',debut_date:'2020-01-01'},{id:id(2),slug:'member-b',display_name:'B',primary_platform:'twitch',review_status:'approved',is_active:true,country:'EN'},{id:id(3),slug:'hidden',display_name:'Hidden',primary_platform:'youtube',review_status:'approved',is_active:false}]);
   const rows=[
    {n:10,status:'live',viewers:10,start:'2026-09-29T10:00:00.000000Z'},
    {n:11,status:'live',viewers:null,start:'2026-09-29T09:00:00.000000Z'},
    {n:12,status:'scheduled',scheduled:'2026-09-29T12:05:00.000000Z'},
    {n:13,status:'scheduled',scheduled:'2026-09-29T12:05:00.000001Z'},
    {n:14,status:'scheduled',scheduled:'2026-09-29T10:30:00.000000Z'},
    {n:15,status:'scheduled',scheduled:'2026-09-29T10:29:59.999999Z'},
    {n:16,status:'scheduled',scheduled:'2026-10-06T12:00:00.000000Z'},
    {n:17,status:'scheduled',scheduled:'2026-10-06T12:00:00.000001Z'},
    {n:18,status:'ended',end:'2026-09-28T12:00:00.000000Z',start:'2026-09-28T10:00:00.000000Z'},
    {n:19,status:'ended',end:'2026-09-27T12:00:00.000000Z'},
    {n:20,status:'ended',end:'2026-09-29T11:00:00.000000Z',archive:false},
    {n:21,status:'live',hidden:true}, {n:22,status:'live',channel:3},
    {n:23,status:'scheduled',platform:'twitch',video:'schedule:23',scheduled:'2026-09-29T12:01:00.000000Z'},
   ];
   await put('stream',rows.map(x=>({id:id(x.n),channel_id:id(x.channel??(x.n%2?2:1)),platform:x.platform??'youtube',platform_video_id:x.video??'video-'+x.n,title:'Title '+x.n,status:x.status,concurrent_viewers:x.viewers??null,actual_start_at:x.start??null,actual_end_at:x.end??null,scheduled_start_at:x.scheduled??null,is_hidden:x.hidden??false,has_archive:x.archive??true,topic_slug:x.n===10?'apex':null})));
  };
  await t.test('home is one clock/snapshot and live/upcoming/recent boundaries, ordering and subtitles match source',async()=>{
   await reset();await seed();for(const opts of [{},{channelIdsFilter:[]},{channelIdsFilter:[id(1)]},{branchFilter:'EN'},{memberSlugsFilter:[]},{memberSlugsFilter:['member-b']},{platformFilter:'twitch'},{gameFilter:'apex'}]){meter();const snapshot=await compare('listHomeFeedSnapshot',opts);assert.equal(calls,1);assert.equal(snapshot.snapshotAtMs,Date.parse(NOW));}
   for(const name of ['listLiveStreams','listUpcomingStreams','listRecentStreams'])for(const opts of [{},{limit:2},{limit:0},{limit:50,withinHours:168}])await compare(name,opts);
   assert.equal(writes,0);
  });
  await t.test('cursor precision, count predicates, channel directory/detail and public syndication match source',async()=>{
   await reset();await seed();await put('channel_platform_link',[{id:id(50),channel_id:id(1),platform:'youtube',platform_channel_id:'UCA',platform_handle:'@A',last_successful_poll_at:'2026-09-29T11:30:00.000000Z',poll_interval_seconds:300},{id:id(51),channel_id:id(2),platform:'twitch',platform_channel_id:'B',platform_handle:'b'}]);
   for(const kind of ['live','upcoming','recent'])for(const o of [{},{withinHours:168},{channelIdsFilter:[]},{branchFilter:'EN'}])await compare('countFeedStreams',kind,o);
   await compare('listUpcomingStreams',{withinHours:168,withCursor:true,cursor:{at:'2026-09-29T21:05:00.000001+09:00',id:id(13)}});await compare('listUpcomingStreams',{withinHours:168,withCursor:true,offset:1});await compare('listRecentStreams',{withinHours:168,withCursor:true,cursor:{at:'2026-09-28T12:00:00.000000Z',id:id(18)}});
   for(const slug of ['member-a','member-b','hidden','missing'])await compare('getChannelBySlug',slug);for(const c of [1,2,3]){await compare('listChannelPlatformLinks',id(c));for(const status of ['live','scheduled','ended'])await compare('listChannelStreams',id(c),status,50,0);await compare('listChannelUpcomingStreamsForCalendar',id(c),50);}
   await compare('getPollFreshness');await compare('listAllChannels');await compare('listStreamsForChannels',[id(1),id(2)],{upcomingHours:168,recentHours:168});await compare('listStreamsForChannels',[]);
   for(const n of [10,18,20,21,22,23,99])await compare('getStreamByPlatformId','youtube','video-'+n);for(const n of [0,1,50]){await compare('listSyndicationStreams',n);await compare('listRecentlyUpdatedStreams',n);}assert.equal(writes,0);
  });
  await t.test('D1-only members-only flag rides on cards as isMembersOnly:true, drops subtitle flags and never leaks av',async()=>{
   // PR 1 projects is_members_only as bit 0 of `av`; bit 1 is reserved for PR 2. The source fixture is frozen, so the
   // flag is set in D1 only: video-10 is live with a subtitle track in the stub key sets, video-18 is a recent archive.
   await reset();await seed();await d1.prepare("UPDATE public__stream SET is_members_only=1 WHERE platform='youtube' AND platform_video_id IN('video-10','video-18')").run();
   const flagged=new Set(['video-10','video-18']),seen=new Set(),noAv=v=>{if(Array.isArray(v))v.forEach(noAv);else if(v&&typeof v==='object'&&!(v instanceof Date)){assert.equal(Object.hasOwn(v,'av'),false,JSON.stringify(v));Object.values(v).forEach(noAv);}};
   const check=cards=>{noAv(cards);for(const c of cards){if(flagged.has(c.platformVideoId)){seen.add(c.platformVideoId);assert.equal(c.isMembersOnly,true,c.platformVideoId);assert.equal(Object.hasOwn(c,'hasSubtitles'),false,c.platformVideoId);assert.equal(Object.hasOwn(c,'hasSubtitlesPending'),false,c.platformVideoId);}else assert.equal(Object.hasOwn(c,'isMembersOnly'),false,c.platformVideoId);}return cards;};
   const home=await r.current.listHomeFeedSnapshot({});check([...home.live,...home.upcoming,...home.recent]);
   assert.equal(home.live.find(c=>c.platformVideoId==='video-10')?.isMembersOnly,true);assert.equal(home.recent.find(c=>c.platformVideoId==='video-18')?.isMembersOnly,true);
   // flags() still decorates unflagged cards: video-12 is the stub's pending subtitle job.
   assert.equal(home.live.find(c=>c.platformVideoId==='video-12')?.hasSubtitlesPending,true);
   const live=check(await r.current.listChannelStreams(id(1),'live',50,0)),ended=check(await r.current.listChannelStreams(id(1),'ended',50,0));
   assert.ok(live.some(c=>c.platformVideoId==='video-10'));assert.ok(ended.some(c=>c.platformVideoId==='video-18'));
   check(await r.current.listLiveStreams({}));check(await r.current.listRecentStreams({withinHours:168}));check(await r.current.listUpcomingStreams({withinHours:168,withCursor:true}));
   for(const n of [10,18,11]){const s=await r.current.getStreamByPlatformId('youtube','video-'+n);assert.ok(s);check([s]);}
   assert.deepEqual([...seen].sort(),['video-10','video-18']);assert.equal(f.pgCalls,0);assert.equal(writes,0);
  });
  await t.test('D1-only archive-unavailable stamp rides on cards as archiveUnavailable:true, leaves the recent feed, drops subtitle flags and never leaks av',async()=>{
   // Bit 1 of `av` is archive_unavailable_at IS NOT NULL (D1-only DDL). video-18 is a recent archive of channel 1; the
   // stamp is set in D1 only, since the source fixture is frozen.
   await reset();await seed();
   const noAv=v=>{if(Array.isArray(v))v.forEach(noAv);else if(v&&typeof v==='object'&&!(v instanceof Date)){assert.equal(Object.hasOwn(v,'av'),false,JSON.stringify(v));Object.values(v).forEach(noAv);}};
   const homeBefore=await r.current.listHomeFeedSnapshot({}),recentBefore=await r.current.listRecentStreams({withinHours:168}),countBefore=await r.current.countFeedStreams('recent',{withinHours:168});
   assert.ok(homeBefore.recent.some(c=>c.platformVideoId==='video-18'));assert.ok(recentBefore.some(c=>c.platformVideoId==='video-18'));
   await d1.prepare("UPDATE public__stream SET archive_unavailable_at='2026-09-29T12:00:00.000000Z' WHERE platform='youtube' AND platform_video_id='video-18'").run();
   const home=await r.current.listHomeFeedSnapshot({});noAv(home);
   assert.deepEqual(home.recent.map(c=>c.platformVideoId),homeBefore.recent.map(c=>c.platformVideoId).filter(v=>v!=='video-18'),'an unavailable archive leaves the home recent arm');
   assert.deepEqual(home.live,homeBefore.live);assert.deepEqual(home.upcoming,homeBefore.upcoming);
   const recent=await r.current.listRecentStreams({withinHours:168});noAv(recent);
   assert.deepEqual(recent.map(c=>c.platformVideoId),recentBefore.map(c=>c.platformVideoId).filter(v=>v!=='video-18'));
   assert.equal(await r.current.countFeedStreams('recent',{withinHours:168}),countBefore-1);
   for(const c of [...home.live,...home.upcoming,...home.recent,...recent])assert.equal(Object.hasOwn(c,'archiveUnavailable'),false,c.platformVideoId);
   const ended=await r.current.listChannelStreams(id(1),'ended',50,0);noAv(ended);
   const tagged=ended.find(c=>c.platformVideoId==='video-18');assert.ok(tagged,'the channel archive list keeps it, tagged');
   assert.equal(tagged.archiveUnavailable,true);for(const k of ['isMembersOnly','hasSubtitles','hasSubtitlesPending'])assert.equal(Object.hasOwn(tagged,k),false,k);
   for(const c of ended.filter(c=>c.platformVideoId!=='video-18'))assert.equal(Object.hasOwn(c,'archiveUnavailable'),false,c.platformVideoId);
   const watch=await r.current.getStreamByPlatformId('youtube','video-18');noAv([watch]);assert.equal(watch.archiveUnavailable,true);assert.equal(Object.hasOwn(watch,'isMembersOnly'),false);
   // Both flags: the card carries both; the UI shows only Unavailable.
   await d1.prepare("UPDATE public__stream SET is_members_only=1 WHERE platform='youtube' AND platform_video_id='video-18'").run();
   const both=await r.current.getStreamByPlatformId('youtube','video-18');assert.equal(both.archiveUnavailable,true);assert.equal(both.isMembersOnly,true);
   assert.equal(f.pgCalls,0);assert.equal(writes,0);
  });
  await t.test('external detail preserves secondary and legacy platform slots, null defaults and strict expiry',async()=>{
   await reset();await seed();await put('external_streamer',[{id:id(70),raw_name:'External',display_name:'',platform:'youtube',platform_handle:'@yt',platform_channel_id:'UC-ext',channel_url:'https://youtube.test/ext',secondary_platform:'twitch',secondary_handle:'tw',secondary_channel_id:'123',secondary_channel_url:'https://twitch.test/tw',review_status:'approved'},{id:id(71),raw_name:'Pending',review_status:'pending'}]);
   await put('external_stream',[{id:id(80),external_streamer_id:id(70),platform:'twitch',platform_video_id:'tw-live',title:null,status:'live',expires_at:'2026-09-29T12:00:00.000001Z',detected_via_stream_id:id(10)},{id:id(81),external_streamer_id:id(70),platform:'youtube',platform_video_id:'expired',status:'ended',expires_at:'2026-09-29T12:00:00.000000Z'},{id:id(82),external_streamer_id:id(71),platform:'youtube',platform_video_id:'pending',status:'live',expires_at:'2026-10-01T00:00:00.000000Z'}]);
   for(const [platform,video]of [['twitch','tw-live'],['youtube','expired'],['youtube','pending'],['youtube','missing']])await compare('getExternalStreamByPlatformId',platform,video);
  });
  await t.test('archive filters, microsecond duration/time, facets and mode spelling use actual source semantics',async()=>{
   await reset();await seed();const start='2026-09-28T10:00:00.000000Z';const ends=['2026-09-28T10:29:59.999999Z','2026-09-28T10:30:00.000000Z','2026-09-28T11:59:59.999999Z','2026-09-28T12:00:00.000000Z','2026-09-22T12:00:00.000000Z','2025-12-31T23:59:59.999999Z'];
   await put('stream',ends.map((end,i)=>({id:id(100+i),channel_id:id(i%2?2:1),platform:i%2?'twitch':'youtube',platform_video_id:'archive-'+i,title:i===5?String.raw`#İSTANBUL ＃50%_special ＃path\_% #a[b]*? #Σ`:'Archive '+i,status:'ended',actual_start_at:i<4?start:null,actual_end_at:end,has_archive:true,topic_slug:i===2?'apex':i===3?'freechat':null})));
   const games=[' Apex Legends ','Apex Legends','Rust',null,'İSTANBUL','İstanbul'];await put('stream_classification',games.map((game,i)=>({stream_id:id(100+i),stream_type:i===3?'chat':'gaming',game_canonical:game,confidence:0.9,model:'fixture',raw_json:{},classified_at:'2026-09-29T11:00:00.000000Z'})));
   await put('subtitle_track',[{platform:'youtube',platform_video_id:'archive-0',source_lang:'ja',model:'fixture',cues:[]}]);await put('stream_collaborator',[{id:id(201),stream_id:id(100),raw_name:'guest',confidence:0.9,review_status:'approved'},{id:id(202),stream_id:id(101),raw_name:'pending',confidence:0.9,review_status:'pending'}]);
   await put('clip_channel',[{id:id(203),platform_channel_id:'UC-clip',display_name:'Unapproved',review_status:'pending'}]);await put('clip_video',[{id:id(204),clip_channel_id:id(203),platform_video_id:'clip-archive',title:'Clip',source_stream_id:id(100),status:'visible'}]);
   const empty={range:null,year:null,from:null,to:null,platform:null,branch:null,game:null,members:[],durations:[],flags:[],sort:'new',page:1};
   const states=[{}, {durations:['short']},{durations:['mid']},{durations:['long']},{durations:['short','long']},{flags:['sub']},{flags:['collab']},{flags:['clip']},{flags:['sub','collab','clip']},{game:'apex'},{game:'chat'},{game:'freechat'},{game:'istanbul'},{game:'50%_special'},{game:String.raw`path\_%`},{game:'a[b]*?'},{game:'σ'},{members:['member-a']},{platform:'twitch',branch:'EN'},{range:'7d'},{year:2025},{from:'2026-09-28',to:'2026-09-28',year:2025,range:'3d'},{sort:'long'},{sort:'old'}].map(x=>({...empty,...x}));
   for(const filters of states){await compare('getArchiveTotal',filters);for(const offset of [0,1,999])await compare('listArchiveStreams',{limit:3,offset,filters});}
   await compare('getArchiveDropCounts',states.slice(0,8));await compare('getArchiveDropCounts',[]);const facets=await compare('getArchiveFacetCounts');assert.equal(facets.members[0].count,facets.members[1].count);assert.deepEqual(facets.members.map(m=>m.slug),['member-a','member-b']);const options=await compare('listArchiveGameOptions',60);assert.ok(options.some(g=>g.label==='İSTANBUL'&&g.count===2));await compare('listArchiveGameOptions',1);
   for(const gameFilter of ['apex','Rust','chat','freechat','İSTANBUL','50%_special',String.raw`path\_%`,'a[b]*?','σ'])await compare('listRecentStreams',{withinHours:10000,gameFilter});assert.equal(writes,0);
  });
  await t.test('documented hosted50byte GLOB limit preserves long multilingual literal category matches',async()=>{
   await reset();await seed();
   for(const [i,game]of ['An Extremely Long Game Name With Fifty Plus Characters %_\\[x]*?', 'ゲームΣ🎮'.repeat(12)+' END'].entries()){
    await put('stream',[{id:id(500+i*2),channel_id:id(1),platform:'youtube',platform_video_id:'long-'+i,title:'#'+game,status:'ended',actual_start_at:'2026-09-28T10:00:00.000000Z',actual_end_at:'2026-09-28T12:00:00.000000Z',has_archive:true},{id:id(501+i*2),channel_id:id(1),platform:'youtube',platform_video_id:'decoy-'+i,title:'#'+game.slice(0,-3)+'different',status:'ended',actual_end_at:'2026-09-28T12:00:00.000000Z',has_archive:true}]);
    await put('stream_classification',[{stream_id:id(500+i*2),stream_type:'gaming',game_canonical:game,confidence:0.9,model:'fixture',raw_json:{}},{stream_id:id(501+i*2),stream_type:'gaming',game_canonical:game.slice(0,-3)+'different',confidence:0.9,model:'fixture',raw_json:{}}]);
    const filter={range:null,year:null,from:null,to:null,platform:null,branch:null,game,members:[],durations:[],flags:[],sort:'new',page:1};assert.equal(await compare('getArchiveTotal',filter),1);assert.equal((await compare('listArchiveStreams',{limit:36,offset:0,filters:filter})).length,1);assert.equal((await compare('listRecentStreams',{withinHours:168,gameFilter:game})).length,1);
   }
  });
  await t.test('all original cache contracts and actual trusted selector preserve PostgreSQL outside native scope',async()=>{
   await reset();await seed();const keys=['home-feed-snapshot','list-live-streams','list-upcoming-streams','list-recent-streams','count-feed-streams','poll-freshness','get-stream-by-platform-id','list-all-channels','list-channel-streams','list-archive-streams','get-archive-total','get-archive-facet-counts','get-archive-drop-counts','list-archive-game-options','list-syndication-streams-v2','list-channel-upcoming-streams-for-calendar','list-recently-updated-streams'];
   for(const key of keys){const entries=f.caches.filter(x=>x.key[0]===key);assert.equal(entries.length,2,key);assert.deepEqual(entries[0],entries[1]);}
   const expected=await source(()=>r.original.listHomeFeedSnapshot());f.selector=r.actualSelector;f.pgCalls=0;let captured;await r.withNativeWebStorage({binding,namespace:'streams-fixture',textProfile:r.POSTGRES_TEXT_PROFILE.id,similarityThreshold:0.3},async()=>{captured=r.actualSelector();assert.equal(captured,r.actualSelector());assert.deepEqual(await r.current.listHomeFeedSnapshot(),expected);assert.equal(f.pgCalls,0);});const n=calls;await assert.rejects(captured.listLiveStreams(),/different or completed request/);assert.equal(calls,n);assert.deepEqual(await source(()=>r.current.listHomeFeedSnapshot()),expected);assert.equal(calls,n);
  });
  await t.test('failed, missing, writing, oversized and unknown receipts stop without retry or source fallback',async()=>{
   for(const mode of ['lost','failed','metrics','write','bytes']){await reset();await seed();if(mode==='lost')after=()=>{throw Error('lost')};else mutate=rs=>{if(mode==='failed')rs[0].success=false;else if(mode==='metrics')delete rs[0].meta.rows_read;else if(mode==='write')rs[0].meta.rows_written=1;else rs[0].extra='x'.repeat(2*1024*1024);return rs;};await assert.rejects(r.current.listLiveStreams());assert.equal(calls,1);assert.equal(f.pgCalls,0);}await reset();await assert.rejects(r.withQueryAbort(AbortSignal.abort(),()=>r.current.listLiveStreams()));await assert.rejects(r.current.listLiveStreams({memberSlugsFilter:['x'.repeat(65536)]}));assert.equal(calls,0);
  });
  await t.test('representative 30000-row archive preserves source output and records bounded projection/read costs',async()=>{
   await reset();await seed();await pg.query("INSERT INTO stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at,actual_end_at,has_archive)SELECT ('cd000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'youtube','bulk-'||n,'配信 日本語 #イベント '||n,repeat('x',2048),'ended','2026-09-28T10:00:00Z'::timestamptz,'2026-09-28T12:00:00Z'::timestamptz+n*interval '1 microsecond',true FROM generate_series(1,30000)n",[id(1)]);
   await d1.prepare("WITH RECURSIVE ns(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM ns WHERE n<30000)INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,description,status,actual_start_at,actual_end_at,has_archive)SELECT 'cd000000-0000-4000-8000-'||printf('%012d',n),?,'youtube','bulk-'||n,'配信 日本語 #イベント '||n,printf('%.*c',2048,'x'),'ended','2026-09-28T10:00:00.000000Z','2026-09-28T12:00:00.'||printf('%06d',n)||'Z',1 FROM ns").bind(id(1)).run();
   await pg.query("INSERT INTO stream_classification(stream_id,stream_type,confidence,model,raw_json,game_canonical)SELECT id,'gaming',0.9,'fixture','{}'::jsonb,CASE WHEN substring(platform_video_id from 6)::int%5=0 THEN 'İSTANBUL' WHEN substring(platform_video_id from 6)::int%5=1 THEN 'ゲームΣ' ELSE 'Apex Legends' END FROM stream WHERE platform_video_id LIKE 'bulk-%'");
   await d1.prepare("INSERT INTO public__stream_classification(stream_id,stream_type,confidence,model,raw_json,game_canonical)SELECT id,'gaming',0.9,'fixture','{}',CASE WHEN CAST(substr(platform_video_id,6)AS INTEGER)%5=0 THEN 'İSTANBUL' WHEN CAST(substr(platform_video_id,6)AS INTEGER)%5=1 THEN 'ゲームΣ' ELSE 'Apex Legends' END FROM public__stream WHERE platform_video_id GLOB 'bulk-*'").run();
   const filters={range:null,year:null,from:null,to:null,platform:null,branch:null,game:null,members:[],durations:[],flags:[],sort:'new',page:1};
   for(const [name,args,bound]of [['listHomeFeedSnapshot',[],1000],['listArchiveStreams',[{limit:36,offset:0,filters}],1000],['getArchiveTotal',[filters],150000],['getArchiveTotal',[{...filters,game:'ゲームΣ'}],2000000],['getArchiveTotal',[{...filters,game:'イベント'}],3000000],['listArchiveGameOptions',[60],250000],['getArchiveFacetCounts',[],500000],['getStreamByPlatformId',['youtube','bulk-2500'],20],['listChannelUpcomingStreamsForCalendar',[id(1),50],100],['listChannelStreams',[id(1),'ended',200,0],200000],['listAllChannels',[],150000]]){meter();const actual=await compare(name,...args);if(name==='listArchiveStreams')t.diagnostic(JSON.stringify((await d1.prepare('EXPLAIN QUERY PLAN '+queries[0]).bind(36,0).all()).results));assert.ok(reads<=bound,name+' read rows='+reads);assert.ok(bytes<200000,name+' bytes='+bytes);assert.equal(writes,0);t.diagnostic(JSON.stringify({case:name,game:args[0]?.game,calls,reads,writes,bytes,sqlMs,...comparison,count:Array.isArray(actual)?actual.length:undefined}));}
  });
 }finally{await mf?.dispose();await pg?.close();globalThis.fetch=savedFetch;delete globalThis.__streams;rmSync(dir,{recursive:true,force:true});}
});
