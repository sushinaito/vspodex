import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {buildSchema} from './schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const original=readFileSync(new URL('./fixtures/channel-playlists-source.ts',import.meta.url),'utf8'),originalReconcile=readFileSync(new URL('./fixtures/playlist-reconcile-source.ts',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(original).digest('hex'),'772840d2fcb64f210227f7f4b92a543f0a22207700fd0c857f896f13904386ac');
assert.equal(createHash('sha256').update(originalReconcile).digest('hex'),'4a9a648588b0a3b0487ae66a29fd2cdefc22fcbb11e031721e4e4af9d4cc1f49');
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),key=n=>'UC'+String(n).padStart(22,'0'),pl=n=>'PL'+String(n).padStart(32,'0'),vid=n=>'v'+String(n).padStart(10,'0');
const q=s=>'"'+s.replaceAll('"','""')+'"';

test('actual channel playlist refresh preserves source snapshots and shared native quota',async t=>{
 const f=globalThis.__playlistJob={now:NOW,pgCalls:0,allowPg:false,db:null,logs:[],requests:[],fetch:null,slug:'',timeout:'300000'};
 const dir=mkdtempSync(tmpdir()+'/d1-playlists-');let mf,pg,quota;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {runRefreshChannelPlaylists,refreshOneChannel} from './apps/worker/src/cli/refresh-channel-playlists.ts';",
   "export {createD1ChannelPlaylistStore} from './apps/worker/src/lib/d1-channel-playlists.ts';",
   "export {createD1WorkerQuotaRuntime} from './apps/worker/src/lib/d1-youtube-quota-runtime.ts';",
   "export {installWorkerYouTubeQuotaRuntime} from './apps/worker/src/lib/youtube-quota-runtime.ts';",
   "export {runRefreshChannelPlaylists as sourceRun,refreshOneChannel as sourceChannel} from 'source-playlists';",
   "export {reconcilePlaylistItems as sourceReconcile} from 'source-reconcile';",
   "export {drizzle} from 'drizzle-orm/pglite';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
   define:{'process.env.YOUTUBE_API_KEYS':'"fixture-key001"','process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"','process.env.PLAYLIST_REFRESH_CHANNEL_SLUG':'globalThis.__playlistJob.slug','process.env.PLAYLIST_REFRESH_CHANNEL_TIMEOUT_MS':'globalThis.__playlistJob.timeout'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__playlistJob.now]));}static now(){return globalThis.__playlistJob.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const fetch=(...a)=>globalThis.__playlistJob.fetch(...a);"},
   plugins:[{name:'offline-playlists',setup(b){
    b.onResolve({filter:/^source-playlists$/},()=>({path:'job',namespace:'oracle'}));
    b.onResolve({filter:/^source-reconcile$/},()=>({path:'reconcile',namespace:'oracle'}));
    b.onResolve({filter:/playlist-reconcile$/},a=>a.namespace==='oracle'?{path:'reconcile',namespace:'oracle'}:undefined);
    b.onLoad({filter:/.*/,namespace:'oracle'},a=>({contents:a.path==='job'?original:originalReconcile,loader:'ts',resolveDir:root+'apps/worker/src/'+(a.path==='job'?'cli':'lib')}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?(?:db|log)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
    b.onResolve({filter:/\/quota$/},a=>a.namespace==='oracle'||a.importer.endsWith('/refresh-channel-playlists.ts')?{path:'quota',namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__playlistJob;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}":a.path==='quota'?"export async function getQuotaSnapshot(){const f=globalThis.__playlistJob;if(!f.allowPg)throw Error('PostgreSQL quota fallback forbidden');return{mode:'normal',unitsUsed:0,limit:60000};}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__playlistJob.logs.push({k,a})]));export async function sleep(ms,signal){signal?.throwIfAborted();}"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'playlists',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'playlists-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements){
   let sql=s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'");
   sql=sql.replaceAll(YOUTUBE_CLOCK_MS,s.id==='playlist-reconcile-guard-final'?'(SELECT ms FROM fixture_clock)':String(NOW));await d1.prepare(sql).run();
  }
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+q(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['channel','channel_platform_link','stream','channel_playlist','channel_playlist_item'];
  for(const name of names){const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>q(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+stamp(NOW)+"'::timestamptz"):''));for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);await pg.exec('CREATE TABLE '+q(name)+'('+defs.join(',')+')');for(const i of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(i.definition);}
  f.db=r.drizzle(pg);
  let calls=0,bytes=0,reads=0,writes=0,before=null,after=null,mutate=null,http=null,store;
  const record=out=>{bytes+=Buffer.byteLength(JSON.stringify(out));for(const v of Array.isArray(out)?out:[out]){reads+=v.meta?.rows_read??0;writes+=v.meta?.rows_written??0;}};
  const originals=new WeakMap(),sqls=new WeakMap();
  const wrap=(s,sql)=>{const w={bind:(...v)=>{assert.ok(v.length<=100);return wrap(s.bind(...v),sql);},all:async()=>{calls++;await before?.(sql);const out=await s.all();record(out);await after?.(sql);return mutate?mutate(out,sql):out;},run:async()=>{calls++;await before?.(sql);const out=await s.run();record(out);await after?.(sql);return out;},raw:async()=>{calls++;const out=await s.all();record(out);return out.results.map(Object.values);}};originals.set(w,s);sqls.set(w,sql);return w;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now)+"'").replaceAll(YOUTUBE_CLOCK_MS,String(f.now))),sql),batch:async statements=>{calls++;const sql=statements.map(s=>sqls.get(s)).join('\n');await before?.(sql);const out=await d1.batch(statements.map(s=>originals.get(s)));record(out);await after?.(sql);return mutate?mutate(out,sql):out;}};
  const insert=async(table,values)=>{
   const keys=Object.keys(values),definition=catalog.tables.find(t=>t.name===table&&t.schema==='public');
   const native=Object.entries(values).map(([key,v])=>{const type=definition.columns.find(c=>c.name===key).type;return typeof v==='boolean'?Number(v):v!==null&&(type==='jsonb'||type.endsWith('[]'))?JSON.stringify(v):v;});
   await d1.prepare('INSERT INTO public__'+table+'('+keys.join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...native).run();
   if(names.includes(table))await pg.query('INSERT INTO '+table+'('+keys.join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));
  };
  const channel=async(n,extra={})=>{await insert('channel',{id:id(n),slug:'talent'+n,display_name:'Talent'+n,primary_platform:'youtube',review_status:'approved',...extra});await insert('channel_platform_link',{id:id(100+n),channel_id:id(n),platform:'youtube',platform_channel_id:key(n)});};
  const playlist=async(n,extra={})=>insert('channel_playlist',{id:id(200+n),channel_id:id(1),platform:'youtube',platform_playlist_id:pl(n),title:'old '+n,...extra});
  const item=(position,video=1,extra={})=>({playlistId:id(201),position,platformVideoId:vid(video),title:'item '+position,thumbnailUrl:null,streamId:null,...extra});
  const target={channelId:id(1),platformChannelId:key(1),slug:'talent1'};
  const signal=()=>new AbortController().signal;
  const logical=async native=>{
   const parents=native?(await d1.prepare('SELECT * FROM public__channel_playlist ORDER BY platform_playlist_id').all()).results:(await pg.query('SELECT * FROM channel_playlist ORDER BY platform_playlist_id')).rows;
   const children=native?(await d1.prepare('SELECT * FROM public__channel_playlist_item ORDER BY playlist_id,position').all()).results:(await pg.query('SELECT * FROM channel_playlist_item ORDER BY playlist_id,position')).rows;
   return{parents:parents.map(({id,...v})=>({...v,is_hidden:!!v.is_hidden,refreshed_at:new Date(v.refreshed_at).toISOString(),created_at:new Date(v.created_at).toISOString()})),children:children.map(({playlist_id,...v})=>({playlist:parents.find(p=>p.id===playlist_id).platform_playlist_id,...v})).sort((a,b)=>a.playlist.localeCompare(b.playlist)||a.position-b.position)};
  };
  const oracle=async fn=>{f.allowPg=true;try{return await fn();}finally{f.allowPg=false;}};
  const seedItems=async(items)=>{for(const row of items)await insert('channel_playlist_item',{playlist_id:row.playlistId,position:row.position,platform_video_id:row.platformVideoId,title:row.title,thumbnail_url:row.thumbnailUrl,stream_id:row.streamId});};
  let listed=[],videos=new Map();
  const reset=async()=>{
   await quota?.drain();before=after=mutate=http=null;
   for(const name of ['channel_playlist_item','channel_playlist','channel_platform_link','stream','channel']){await d1.prepare('DELETE FROM public__'+name).run();await pg.exec('DELETE FROM '+name);}
   for(const name of ['youtube_admission_day','youtube_quota_usage','youtube_status_control','youtube_status_frame'])await d1.prepare('DELETE FROM public__'+name).run();
   await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();
   f.now=NOW;f.pgCalls=0;f.allowPg=false;f.logs=[];f.requests=[];f.slug='';listed=[];videos=new Map();
   await channel(1);await insert('youtube_status_control',{id:true,mode:'legacy',generation:1,strict_since:'2026-09-28',entered_at:stamp(NOW)});
   await insert('youtube_status_frame',{id:true,last_frame:-1,cursor_video:''});await insert('youtube_admission_day',{usage_date:'2026-09-28',ordinary:0,status:0,search:0});
   quota=r.installWorkerYouTubeQuotaRuntime(r.createD1WorkerQuotaRuntime(binding,60000));store=r.createD1ChannelPlaylistStore(binding,quota.snapshot);
   f.fetch=async(url,options={})=>{options.signal?.throwIfAborted();const u=new URL(url);f.requests.push(u);const custom=await http?.(u,options);if(custom)return custom;assert.equal(u.hostname,'www.googleapis.com');
    if(u.pathname.endsWith('/playlists')){
     const ids=u.searchParams.has('channelId')?listed:[u.searchParams.get('id')];
     return Response.json({items:ids.map(p=>({id:p,snippet:{title:'Public '+p,description:'description'},contentDetails:{itemCount:(videos.get(p)??[]).length}}))});
    }
    if(u.pathname.endsWith('/playlistItems')){
     const p=u.searchParams.get('playlistId'),all=videos.get(p)??[],offset=Number(u.searchParams.get('pageToken')??0),cap=Number(u.searchParams.get('maxResults'));
     const items=all.slice(offset,offset+cap).map(v=>({contentDetails:{videoId:v.platformVideoId},snippet:{title:v.title,position:v.position}}));
     return Response.json({items,pageInfo:{totalResults:all.length},...(offset+cap<all.length?{nextPageToken:String(offset+cap)}:{})});
    }
    throw Error('Unexpected synthetic YouTube URL '+u.pathname);
   };
   calls=bytes=reads=writes=0;
  };
  await t.test('inert constructor, already-aborted run and incomplete native composition never call PG/HTTP',async()=>{
   await reset();assert.equal(calls,0);assert.equal(store.storage,'d1');assert.throws(()=>r.createD1ChannelPlaylistStore(binding,undefined),/quota/i);
   await r.runRefreshChannelPlaylists({signal:AbortSignal.abort(),store});
   await assert.rejects(r.runRefreshChannelPlaylists({signal:signal(),store:{storage:'d1'}}),/store|native/i);
   assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('targets require active approved YouTube link; slug filtering remains SQL-projected',async()=>{
   await reset();await channel(2,{is_active:false});await channel(3,{review_status:'pending'});await channel(4);
   assert.deepEqual((await store.targets(null,signal())).map(v=>v.channelId).sort(),[id(1),id(4)]);
   assert.deepEqual((await store.targets('talent4',signal())).map(v=>v.channelId),[id(4)]);
   f.slug='missing';await r.runRefreshChannelPlaylists({signal:signal(),store});assert.equal(f.requests.length,0);assert.equal(f.pgCalls,0);
  });
  await t.test('actual metadata unhide/missing hide and item snapshots match original PostgreSQL caller',async()=>{
   await reset();await playlist(1,{is_hidden:true});await playlist(2);await seedItems([item(0,2),item(3,3)]);
   await insert('stream',{id:id(300),channel_id:id(1),platform:'youtube',platform_video_id:vid(1),title:'source',status:'ended'});
   listed=[pl(1),pl(3)];videos.set(pl(1),[item(0,1),item(1,1)]);videos.set(pl(3),[item(0,4)]);
   const native=await r.refreshOneChannel(undefined,target,{signal:signal(),store});
   const source=await oracle(()=>r.sourceChannel(f.db,target,{signal:signal()}));
   await quota.drain();assert.deepEqual(native,source);assert.deepEqual(await logical(true),await logical(false));
   const data=await logical(true);assert.equal(data.parents.find(p=>p.platform_playlist_id===pl(1)).is_hidden,false);assert.equal(data.parents.find(p=>p.platform_playlist_id===pl(2)).is_hidden,true);
   assert.equal(data.children.filter(v=>v.stream_id===id(300)).length,2);assert.equal(f.pgCalls,0);
  });
  await t.test('atomic reconciliation supports duplicates by position and suppresses no-op updates',async()=>{
   await reset();await playlist(1);const values=[item(0),item(1),item(5,5)];
   assert.deepEqual(await store.reconcile(id(201),values,signal()),await oracle(()=>r.sourceReconcile(f.db,id(201),values,signal())));
   const priorWrites=writes,beforeCalls=calls;
   assert.deepEqual(await store.reconcile(id(201),values,signal()),{changed:0,removed:0});assert.equal(calls-beforeCalls,1);assert.ok(writes-priorWrites<=4);
   const changed=[{...item(0),title:'new'},item(1)];
   assert.deepEqual(await store.reconcile(id(201),changed,signal()),await oracle(()=>r.sourceReconcile(f.db,id(201),changed,signal())));
   assert.deepEqual(await logical(true),await logical(false));assert.equal(await d1.prepare('SELECT count(*) n FROM app_playlist_reconcile_guard').first('n'),0);
  });
  await t.test('empty authoritative snapshot removes old positions and missing parent causes no mutation',async()=>{
   await reset();await playlist(1);await seedItems([item(0),item(2)]);
   assert.deepEqual(await store.reconcile(id(201),[],signal()),{changed:0,removed:2});
   await assert.rejects(store.reconcile(id(999),[],signal()),/disappeared|parent/i);
   await assert.rejects(store.reconcile(id(999),[item(0,1,{playlistId:id(999)})],signal()),/disappeared|parent/i);
   assert.equal((await logical(true)).children.length,0);
  });
  await t.test('late FK failure and expired final transaction guard roll back every item change',async()=>{
   await reset();await playlist(1);await seedItems([item(0),item(4)]);const saved=await logical(true);
   await assert.rejects(store.reconcile(id(201),[item(0,7),item(1,8,{streamId:id(999)})],signal()),/FOREIGN KEY/);assert.deepEqual(await logical(true),saved);
   await d1.prepare("CREATE TRIGGER advance_playlist_clock AFTER INSERT ON public__channel_playlist_item BEGIN UPDATE fixture_clock SET ms=ms+6000;END").run();
   try{await assert.rejects(store.reconcile(id(201),[item(0,7),item(1,8)],signal()),/expired playlist/i);assert.deepEqual(await logical(true),saved);}
   finally{await d1.prepare('DROP TRIGGER advance_playlist_clock').run();}
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_playlist_reconcile_guard').first('n'),0);
  });
  await t.test('concurrent whole snapshots serialize and leave exactly one complete result',async()=>{
   await reset();await playlist(1);
   await Promise.all([store.reconcile(id(201),[item(0,1),item(1,1)],signal()),store.reconcile(id(201),[item(7,7)],signal())]);
   const children=(await logical(true)).children;assert.ok(children.length===1||children.length===2);
   assert.deepEqual(children.map(v=>v.position),children.length===1?[7]:[0,1]);
  });
  await t.test('unknown reconciliation acknowledgement does not replay committed work',async()=>{
   await reset();await playlist(1);after=async sql=>{if(sql.includes('app_playlist_reconcile_guard'))throw Error('lost playlist receipt');};
   await assert.rejects(store.reconcile(id(201),[item(0)],signal()),/lost playlist receipt/);assert.equal(calls,1);assert.equal((await logical(true)).children.length,1);
  });
  await t.test('invalid input, canceled calls, missing receipts and command byte overflow fail closed',async()=>{
   await reset();await playlist(1);
   for(const values of [[item(0),item(0)],[item(-1)],[item(0,1,{playlistId:id(202)})],Array.from({length:201},(_,i)=>item(i)),[item(0,1,{title:'x'.repeat(1100000)})]])await assert.rejects(store.reconcile(id(201),values,signal()),/snapshot|bound|invalid/i);
   await assert.rejects(store.reconcile(id(201),[],AbortSignal.abort()));assert.equal(calls,0);
   mutate=(out,sql)=>sql.includes('app_playlist_reconcile_guard')?out.slice(1):out;
   await assert.rejects(store.reconcile(id(201),[item(0)],signal()),/acknowledg|receipt/i);assert.equal(calls,1);
  });
  await t.test('incomplete upstream listing and item pages cannot hide/delete existing data',async()=>{
   await reset();await playlist(1);await seedItems([item(0)]);
   http=async u=>u.pathname.endsWith('/playlists')?Response.json({items:[],pageInfo:{totalResults:1}}):null;
   const saved=await logical(true);await assert.rejects(r.refreshOneChannel(undefined,target,{signal:signal(),store}),/incomplete/);assert.deepEqual(await logical(true),saved);
   http=async u=>u.pathname.endsWith('/playlistItems')?Response.json({items:[],pageInfo:{totalResults:5}}):null;listed=[pl(1)];
   await assert.rejects(r.refreshOneChannel(undefined,target,{signal:signal(),store}),/incomplete/);assert.equal((await logical(true)).children.length,1);
  });
  await t.test('a permanently unavailable playlist retires while later siblings still refresh',async()=>{
   await reset();listed=[pl(1),pl(2)];videos.set(pl(2),[item(0)]);
   http=async u=>u.pathname.endsWith('/playlists')&&u.searchParams.get('id')===pl(1)?Response.json({items:[],pageInfo:{totalResults:0}}):null;
   const result=await r.refreshOneChannel(undefined,target,{signal:signal(),store});assert.equal(result.hidden,1);assert.equal(result.itemsWritten,1);
   const data=await logical(true);assert.equal(data.parents.find(p=>p.platform_playlist_id===pl(1)).is_hidden,true);assert.equal(data.children[0].playlist,pl(2));
  });
  await t.test('shared quota pressure and lost admission block all YouTube dispatch',async()=>{
   await reset();await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50000').run();await r.runRefreshChannelPlaylists({signal:signal(),store});assert.equal(f.requests.length,0);
   await reset();listed=[pl(1)];after=async sql=>{if(sql.includes('app_youtube_admission'))throw Error('lost admission');};
   await r.runRefreshChannelPlaylists({signal:signal(),store});assert.equal(f.requests.length,0);assert.equal((await logical(true)).parents.length,0);
  });
  await t.test('cancellation while metadata is pending prevents item fetch and later writes',async()=>{
   await reset();listed=[pl(1)];const controller=new AbortController();after=async sql=>{if(sql.includes('INSERT INTO public__channel_playlist('))controller.abort();};
   await assert.rejects(r.refreshOneChannel(undefined,target,{signal:controller.signal,store}));
   assert.equal(f.requests.length,1);assert.equal((await logical(true)).children.length,0);
  });
  await t.test('wall-clock channel expiry rejects a late HTTP result before metadata writes',async()=>{
   await reset();listed=[pl(1)];
   http=async u=>{if(u.pathname.endsWith('/playlists')&&u.searchParams.has('channelId'))f.now=NOW+2000;};
   await assert.rejects(r.refreshOneChannel(undefined,target,{signal:signal(),store,deadlineMs:NOW+1000}),/deadline|expired/i);
   assert.equal((await logical(true)).parents.length,0);assert.equal(f.requests.length,1);
  });
  await t.test('200-item prefix is authoritative, bounded and committed once with real provider admission',async()=>{
   await reset();await playlist(1);await seedItems([item(350,350)]);listed=[pl(1)];videos.set(pl(1),Array.from({length:250},(_,i)=>item(i,i+1)));
   await r.runRefreshChannelPlaylists({signal:signal(),store});await quota.drain();
   assert.equal((await logical(true)).children.length,200);assert.equal(f.requests.length,6);assert.equal(f.pgCalls,0);
   assert.equal((await d1.prepare('SELECT ordinary FROM public__youtube_admission_day').first()).ordinary,6);
   assert.ok(calls<=15);assert.ok(bytes<40000);assert.ok(reads<15000);assert.ok(writes<3000);
   t.diagnostic(JSON.stringify({case:'200-item-actual-playlist-job',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,providerRequests:f.requests.length}));
  });
  await t.test('one channel failure does not abandon a later channel and default PostgreSQL remains usable',async()=>{
   await reset();await channel(2);
   http=async u=>u.searchParams.get('channelId')===key(1)?new Response('fixture upstream failure',{status:500}):null;
   await r.runRefreshChannelPlaylists({signal:signal(),store});
   assert.deepEqual(f.requests.filter(u=>u.searchParams.has('channelId')).map(u=>u.searchParams.get('channelId')),[key(1),key(2)]);
   assert.equal(f.pgCalls,0);
   await reset();await oracle(()=>r.runRefreshChannelPlaylists({signal:signal()}));
   assert.equal(f.pgCalls,1);assert.equal(f.requests.length,1);
  });
  await t.test('empty public listing hides only that channel and preserves bookmarked items',async()=>{
   await reset();await channel(2);await playlist(1);await playlist(2,{channel_id:id(2)});await seedItems([item(0)]);
   const native=await r.refreshOneChannel(undefined,target,{signal:signal(),store});
   const sourceResult=await oracle(()=>r.sourceChannel(f.db,target,{signal:signal()}));
   assert.deepEqual(native,sourceResult);assert.deepEqual(await logical(true),await logical(false));
   const data=await logical(true);assert.equal(data.parents[0].is_hidden,true);assert.equal(data.parents[1].is_hidden,false);assert.equal(data.children.length,1);
  });
  await t.test('provider daily quota exhaustion stops the remaining channel walk',async()=>{
   await reset();await channel(2);
   http=async()=>Response.json({error:{code:403,message:'quota exceeded',errors:[{reason:'quotaExceeded'}]}},{status:403});
   await r.runRefreshChannelPlaylists({signal:signal(),store});
   assert.equal(f.requests.length,1);assert.equal(f.requests[0].searchParams.get('channelId'),key(1));assert.equal((await logical(true)).parents.length,0);
  });
 }finally{await quota?.drain();await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});delete globalThis.__playlistJob;}
});
