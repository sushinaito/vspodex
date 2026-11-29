import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildSchema} from './schema.mjs';
import {prepareSongSearch} from './song-search-schema.mjs';
import {INGEST_CLOCK_SQL} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const source=readFileSync(new URL('./fixtures/music-playlist-source.ts',import.meta.url),'utf8');
assert.equal(createHash('sha256').update(source).digest('hex'),'9ff7cc04d0f74cc0347c6018e07f777405eb38ae72ff78c06421ed3ed7fbbec4');
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const {PGlite}=createRequire(new URL('../../packages/db/package.json',import.meta.url))('@electric-sql/pglite');
const NOW=Date.parse('2026-09-28T15:30:00Z'),stamp=n=>new Date(n).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),vid=n=>'v'+String(n).padStart(10,'0');
const quote=s=>'"'+s.replaceAll('"','""')+'"';

test('actual music playlist job: native D1, original PostgreSQL and real provider adapter',async t=>{
 const f=globalThis.__musicJob={now:NOW,pgCalls:0,allowPg:false,db:null,logs:[],requests:[],fetch:null,argv:['node','worker','sync-music-playlist']};
 const dir=mkdtempSync(tmpdir()+'/d1-music-playlist-');let pg,mf,quota;
 try{
  const code=await tools('esbuild').build({stdin:{resolveDir:root,contents:[
   "export {runSyncMusicPlaylist,inferPlaylistPerformanceType,MUSIC_PLAYLIST_ID} from './apps/worker/src/cli/sync-music-playlist.ts';",
   "export {createD1MusicPlaylistStore} from './apps/worker/src/lib/d1-music-playlist.ts';",
   "export {normalizePlaylistSongTitle,findPlaylistPerformerIds} from './apps/worker/src/lib/music-metadata.ts';",
   "export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-trigram.ts';",
   "export {createD1WorkerQuotaRuntime} from './apps/worker/src/lib/d1-youtube-quota-runtime.ts';",
   "export {installWorkerYouTubeQuotaRuntime} from './apps/worker/src/lib/youtube-quota-runtime.ts';",
   "export {runSyncMusicPlaylist as sourceRun} from 'original-music-playlist';",
   "export {drizzle} from 'drizzle-orm/pglite';",
  ].join('\n')},bundle:true,write:false,format:'esm',platform:'node',nodePaths:[root+'packages/db/node_modules',root+'apps/worker/node_modules'],
   define:{'process.env.YOUTUBE_API_KEYS':'"fixture-music-key"','process.env.YOUTUBE_DAILY_QUOTA_LIMIT':'"60000"','process.argv':'globalThis.__musicJob.argv'},
   banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);const NativeDate=globalThis.Date;const Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[globalThis.__musicJob.now]));}static now(){return globalThis.__musicJob.now;}static [Symbol.hasInstance](v){return v instanceof NativeDate;}};const fetch=(...a)=>globalThis.__musicJob.fetch(...a);"},
   plugins:[{name:'offline-music',setup(b){
    b.onResolve({filter:/^original-music-playlist$/},()=>({path:'source',namespace:'oracle'}));
    b.onLoad({filter:/.*/,namespace:'oracle'},()=>({contents:source,loader:'ts',resolveDir:root+'apps/worker/src/cli'}));
    b.onResolve({filter:/^(?:\.\.\/|\.\/)+(?:lib\/)?(?:db|log)$/},a=>a.importer.includes('/apps/worker/')||a.namespace==='oracle'?{path:a.path.endsWith('/db')?'db':'log',namespace:'offline'}:undefined);
    b.onResolve({filter:/\/quota$/},a=>a.namespace==='oracle'||a.importer.endsWith('/sync-music-playlist.ts')?{path:'quota',namespace:'offline'}:undefined);
    b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:a.path==='db'?"export function db(){const f=globalThis.__musicJob;f.pgCalls++;if(!f.allowPg)throw Error('PostgreSQL fallback forbidden');return f.db;}":a.path==='quota'?"export async function getQuotaSnapshot(){if(!globalThis.__musicJob.allowPg)throw Error('PostgreSQL quota fallback forbidden');return{mode:'normal',unitsUsed:0,limit:60000};}":"export const log=Object.fromEntries(['info','warn','error','debug'].map(k=>[k,(...a)=>globalThis.__musicJob.logs.push({k,a})]));export async function sleep(ms,signal){signal?.throwIfAborted();}"}));
   }}]});
  writeFileSync(dir+'/runtime.mjs',code.outputFiles[0].text);const r=await import(pathToFileURL(dir+'/runtime.mjs'));
  const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'music-playlist',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'music-playlist-local',UNINITIALIZED:'music-uninitialized-local'}}]}),telemetry:{enabled:false}});
  const d1=await mf.getD1Database('DB');
  await d1.prepare('CREATE TABLE fixture_clock(ms INTEGER)').run();await d1.prepare('INSERT INTO fixture_clock VALUES(?)').bind(NOW).run();
  for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(NOW)+"'").replaceAll(YOUTUBE_CLOCK_MS,s.id==='playlist-reconcile-guard-final'?'(SELECT ms FROM fixture_clock)':String(NOW))).run();
  pg=new PGlite();for(const e of catalog.enums)await pg.exec('CREATE TYPE '+quote(e.name)+' AS ENUM('+e.labels.map(v=>"'"+v+"'").join(',')+')');
  const names=['channel','stream','song','performance','performance_performer'];
  for(const name of names){
   const table=catalog.tables.find(t=>t.schema==='public'&&t.name===name),defs=table.columns.map(c=>quote(c.name)+' '+c.type+(c.nullable?'':' NOT NULL')+(c.default?' DEFAULT '+c.default.replaceAll('now()',"'"+stamp(NOW)+"'::timestamptz"):''));
   for(const c of table.constraints.filter(c=>['p','u','c'].includes(c.kind)))defs.push(c.definition);
   await pg.exec('CREATE TABLE '+quote(name)+'('+defs.join(',')+')');
   for(const index of table.indexes.filter(i=>i.unique&&!table.constraints.some(c=>c.name===i.name)))await pg.exec(index.definition);
  }
  for(const name of names)for(const c of catalog.tables.find(t=>t.schema==='public'&&t.name===name).constraints.filter(c=>c.kind==='f'&&names.includes(c.refTable)))await pg.exec('ALTER TABLE '+quote(name)+' ADD '+c.definition);
  const pgDb=r.drizzle(pg);f.db=pgDb;
  let calls=0,bytes=0,reads=0,writes=0,before=null,after=null,mutate=null,http=null,store,videos=[];
  const raw=new WeakMap(),texts=new WeakMap();
  const record=out=>{bytes+=Buffer.byteLength(JSON.stringify(out));for(const v of Array.isArray(out)?out:[out]){reads+=v.meta.rows_read;writes+=v.meta.rows_written;}};
  const wrap=(s,sql)=>{const v={bind:(...args)=>{assert.ok(args.length<=100);return wrap(s.bind(...args),sql);},all:async()=>{calls++;await before?.(sql);const out=await s.all();record(out);await after?.(sql);return mutate?mutate(out,sql):out;},run:async()=>{calls++;await before?.(sql);const out=await s.run();record(out);await after?.(sql);return out;},raw:async()=>{calls++;const out=await s.all();record(out);return out.results.map(Object.values);}};raw.set(v,s);texts.set(v,sql);return v;};
  const binding={prepare:sql=>wrap(d1.prepare(sql.replaceAll(INGEST_CLOCK_SQL,"'"+stamp(f.now)+"'").replaceAll(YOUTUBE_CLOCK_MS,String(f.now))),sql),batch:async statements=>{calls++;const sql=statements.map(s=>texts.get(s)).join('\n');await before?.(sql);const out=await d1.batch(statements.map(s=>raw.get(s)));record(out);await after?.(sql);return mutate?mutate(out,sql):out;}};
  const put=async(table,values,target='both')=>{
   const keys=Object.keys(values),definition=catalog.tables.find(t=>t.schema==='public'&&t.name===table),native=Object.entries(values).map(([key,v])=>{const type=definition.columns.find(c=>c.name===key).type;return typeof v==='boolean'?Number(v):v!==null&&(type==='jsonb'||type.endsWith('[]'))?JSON.stringify(v):v;});
   if(target!=='pg')await d1.prepare('INSERT INTO public__'+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map(()=>'?').join(',')+')').bind(...native).run();
   if(target!=='pg'&&table==='song'){const plan=prepareSongSearch([{id:values.id,title:values.canonical_title}]);await d1.batch(plan.statements.map(s=>d1.prepare(s.sql).bind(...s.params)));}
   if(target!=='d1'&&names.includes(table))await pg.query('INSERT INTO '+table+'('+keys.map(quote).join(',')+')VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(values));
  };
  const person=(n,extra={})=>put('channel',{id:id(n),slug:'talent'+n,display_name:'Talent'+n,primary_platform:'youtube',review_status:'approved',aliases:[],...extra});
  const stream=(n,extra={})=>put('stream',{id:id(1000+n),channel_id:id(1),platform:'youtube',platform_video_id:vid(n),title:'Song '+n+' / Talent1',status:'ended',actual_start_at:stamp(NOW-60000),actual_end_at:stamp(NOW),...extra});
  const signal=()=>new AbortController().signal;
  const run=()=>r.runSyncMusicPlaylist({signal:signal(),store});
  const oracle=async fn=>{f.allowPg=true;try{return await fn();}finally{f.allowPg=false;}};
  const summary=()=>f.logs.findLast(x=>x.a[0]==='sync-music-playlist: complete')?.a[1];
  const logical=async native=>{
   const tables={};
   for(const table of ['song','performance','performance_performer'])tables[table]=native?(await d1.prepare('SELECT * FROM public__'+table).all()).results:(await pg.query('SELECT * FROM '+table)).rows;
   if(native)for(const song of tables.song){const plan=prepareSongSearch([{id:song.id,title:song.canonical_title}]),expected=JSON.parse(plan.payload)[0].tokens;const doc=await d1.prepare('SELECT trigram_count FROM app_song_search_document WHERE song_id=?').bind(song.id).first();assert.equal(doc?.trigram_count,expected.length);assert.deepEqual((await d1.prepare('SELECT token FROM app_song_search_trigram WHERE song_id=? ORDER BY token').bind(song.id).all()).results.map(r=>r.token),expected);}
   const normalized=(row,table)=>Object.fromEntries(Object.entries(row).map(([k,v])=>{const type=catalog.tables.find(t=>t.schema==='public'&&t.name===table).columns.find(c=>c.name===k).type;return[k,v===null?null:type==='boolean'?Boolean(v):type==='timestamp with time zone'?new Date(v).toISOString():type==='jsonb'&&typeof v==='string'?JSON.parse(v):v];}));
   const songs=tables.song.map(({id,...v})=>normalized(v,'song')).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
   const performances=tables.performance.map(({id,song_id,...v})=>({...normalized(v,'performance'),song:song_id?tables.song.find(s=>s.id===song_id).canonical_title:null})).sort((a,b)=>a.platform_video_id.localeCompare(b.platform_video_id));
   const links=tables.performance_performer.map(({performance_id,...v})=>({video:tables.performance.find(p=>p.id===performance_id).platform_video_id,...v})).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
   return{songs,performances,links};
  };
  const metadata=(candidates,roster)=>candidates.map(candidate=>{const performanceType=r.inferPlaylistPerformanceType(candidate.title);return{candidate,canonicalTitle:r.normalizePlaylistSongTitle(candidate.title)||candidate.title.trim().slice(0,200),performanceType,songType:performanceType==='original'?'original':'cover',performerIds:r.findPlaylistPerformerIds(candidate.title,candidate.channelId,roster)};});
  const prepare=async()=>metadata(await store.candidates(videos,signal()),await store.roster(signal()));
  const reset=async()=>{
   await quota?.drain();before=after=mutate=http=null;f.db=pgDb;
   for(const table of ['performance_performer','performance','song','stream','channel']){await d1.prepare('DELETE FROM public__'+table).run();await pg.exec('DELETE FROM '+table);}
   for(const table of ['youtube_admission_day','youtube_quota_usage','youtube_status_control','youtube_status_frame'])await d1.prepare('DELETE FROM public__'+table).run();
   await d1.prepare('UPDATE fixture_clock SET ms=?').bind(NOW).run();f.now=NOW;f.pgCalls=0;f.allowPg=false;f.logs=[];f.requests=[];f.argv=['node','worker','sync-music-playlist'];videos=[];
   await person(1);await put('youtube_status_control',{id:true,mode:'legacy',generation:1,strict_since:'2026-09-28',entered_at:stamp(NOW)});await put('youtube_status_frame',{id:true,last_frame:-1,cursor_video:''});await put('youtube_admission_day',{usage_date:'2026-09-28',ordinary:0,status:0,search:0});
   quota=r.installWorkerYouTubeQuotaRuntime(r.createD1WorkerQuotaRuntime(binding,60000));store=r.createD1MusicPlaylistStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,quotaSnapshot:quota.snapshot});
   f.fetch=async(url,options={})=>{
    options.signal?.throwIfAborted();const u=new URL(url);assert.equal(u.hostname,'www.googleapis.com');f.requests.push(u);
    const prepaid=await d1.prepare("SELECT ordinary FROM public__youtube_admission_day WHERE usage_date='2026-09-28'").first('ordinary');assert.equal(prepaid,f.requests.length,'each real adapter HTTP is already charged');
    const custom=await http?.(u,options);if(custom)return custom;
    if(u.pathname.endsWith('/playlists'))return Response.json({items:[{id:r.MUSIC_PLAYLIST_ID,snippet:{title:'Curated Music'},contentDetails:{itemCount:videos.length}}]});
    if(u.pathname.endsWith('/playlistItems')){const offset=Number(u.searchParams.get('pageToken')??0),cap=Number(u.searchParams.get('maxResults'));return Response.json({items:videos.slice(offset,offset+cap).map((v,i)=>({contentDetails:{videoId:v},snippet:{title:'Provider '+v,position:offset+i}})),pageInfo:{totalResults:videos.length},...(offset+cap<videos.length?{nextPageToken:String(offset+cap)}:{})});}
    throw Error('Unexpected provider route');
   };
   calls=bytes=reads=writes=0;
  };
  await t.test('constructor, already-aborted run and incomplete native input are inert',async()=>{
   await reset();assert.equal(calls,0);assert.equal(store.storage,'d1');
   assert.throws(()=>r.createD1MusicPlaylistStore(binding,{textProfile:'wrong',quotaSnapshot:quota.snapshot}),/profile/i);
   assert.throws(()=>r.createD1MusicPlaylistStore(binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id}),/quota/i);
   await r.runSyncMusicPlaylist({signal:AbortSignal.abort(),store});await assert.rejects(r.runSyncMusicPlaylist({signal:signal(),store:{storage:'d1'}}),/store|native/i);
   f.argv.push('--unknown');await assert.rejects(run(),/Unknown argument/);assert.equal(calls+f.pgCalls+f.requests.length,0);
  });
  await t.test('actual original caller parity for eligibility, normalized songs, type, performers and durations',async()=>{
   await reset();await person(2,{display_name:'神成きゅぴ / VSPO',aliases:['Kaminari Qpi']});await person(3,{is_active:false});await person(4,{review_status:'pending'});
   await put('song',{id:id(501),canonical_title:'アネモネ',song_type:'cover'});
   await stream(1,{title:'アネモネ / 神成きゅぴ'});await stream(2,{title:'【Original Song】New track / Talent1'});await stream(3,{title:'Duo / Talent1 × Kaminari Qpi',actual_start_at:null,actual_end_at:null});
   await stream(4,{title:'Reverse / Talent1',actual_start_at:stamp(NOW),actual_end_at:stamp(NOW-1)});await stream(5,{status:'live'});await stream(6,{is_hidden:true});await stream(7,{channel_id:id(3)});await stream(8,{channel_id:id(4)});await stream(9,{platform:'twitch'});await stream(10);await stream(11,{title:'DUO / Talent1'});
   await put('performance',{id:id(601),primary_channel_id:id(1),platform:'youtube',platform_video_id:vid(10),performance_type:'cover_video',title_raw:'Existing manual',review_status:'rejected'});
   videos=Array.from({length:12},(_,i)=>vid(i+1));await run();const actual=summary();assert.equal(f.pgCalls,0);await oracle(()=>r.sourceRun({signal:signal()}));assert.deepEqual(summary(),actual);assert.deepEqual(await logical(true),await logical(false));
   assert.equal(actual.inserted,5);assert.equal(actual.songsCreated,3);const output=await logical(true);
   assert.equal(output.performances.find(p=>p.platform_video_id===vid(2)).performance_type,'original');assert.equal(output.performances.find(p=>p.platform_video_id===vid(4)).duration_seconds,0);
   assert.equal(output.links.filter(p=>p.video===vid(3)).length,2);assert.equal(output.performances.find(p=>p.platform_video_id===vid(10)).review_status,'rejected');
  });
  await t.test('source Unicode scalar SQL lookup and JS contextual title keys remain distinct',async()=>{
   await reset();for(const [n,title] of [[1,'İSTANBUL'],[2,'ΟΣ'],[3,'οσ'],[4,'ＫＥＹ'],[5,'ゲーム']]){await put('song',{id:id(500+n),canonical_title:title,song_type:'cover'});await stream(n,{title:title+' / Talent1'});}
   videos=Array.from({length:5},(_,i)=>vid(i+1));await run();const actual=summary();await oracle(()=>r.sourceRun({signal:signal()}));assert.deepEqual(summary(),actual);assert.deepEqual(await logical(true),await logical(false));
   assert.ok(actual.songsCreated>0,'preserve the source Unicode lookup mismatch instead of inventing different identity');
  });
  await t.test('dry-run, empty playlist and all-ineligible results do not write catalog rows',async()=>{
   await reset();await stream(1);videos=[vid(1)];f.argv.push('--dry-run');const beforeWrites=writes;await run();assert.equal(summary().dryRun,true);assert.equal(summary().eligibleMissing,1);assert.equal((await logical(true)).songs.length,0);
   assert.ok(writes>beforeWrites,'actual provider admission remains charged in dry-run');assert.equal(f.pgCalls,0);
   await reset();await run();assert.equal(f.logs.some(x=>x.a[0]==='sync-music-playlist: playlist is empty'),true);assert.equal((await logical(true)).performances.length,0);
   await reset();videos=[vid(999)];await run();assert.equal(summary().eligibleMissing,0);assert.equal((await logical(true)).songs.length,0);
  });
  await t.test('repeat visits skip existing performances and do not rewrite catalog data',async()=>{
   await reset();await stream(1);videos=[vid(1),vid(1)];await run();const saved=await logical(true);await run();assert.equal(summary().inserted,0);assert.equal(summary().eligibleMissing,0);assert.deepEqual(await logical(true),saved);
  });
  await t.test('conflicts discovered at commit preserve the existing performance and its links',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();
   await put('performance',{id:id(601),primary_channel_id:id(1),platform:'youtube',platform_video_id:vid(1),performance_type:'cover_video',title_raw:'Manual ownership',review_status:'rejected'},'d1');
   const result=await store.commit(plan,signal());assert.deepEqual(result,{inserted:0,songsCreated:1,performerLinksCreated:0});const saved=await logical(true);assert.equal(saved.performances[0].title_raw,'Manual ownership');assert.equal(saved.links.length,0);
   f.db=new Proxy(pgDb,{get(target,key){if(key==='transaction')return async cb=>{await put('performance',{id:id(601),primary_channel_id:id(1),platform:'youtube',platform_video_id:vid(1),performance_type:'cover_video',title_raw:'Manual ownership',review_status:'rejected'},'pg');return target.transaction(cb);};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
   await oracle(()=>r.sourceRun({signal:signal()}));assert.deepEqual({inserted:summary().inserted,songsCreated:summary().songsCreated,performerLinksCreated:summary().performerLinksCreated},result);assert.deepEqual(await logical(true),await logical(false));
  });
  await t.test('late performer FK failure rolls back songs and performances',async()=>{
   await reset();await person(2);await stream(1,{title:'Duo / Talent1 × Talent2'});videos=[vid(1)];const plan=await prepare();assert.equal(plan[0].performerIds.length,2);
   await d1.prepare('DELETE FROM public__channel WHERE id=?').bind(id(2)).run();await assert.rejects(store.commit(plan,signal()),/FOREIGN KEY/i);assert.deepEqual(await logical(true),{songs:[],performances:[],links:[]});
  });
  await t.test('expired final transaction guard rolls back the complete new catalog',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();
   await d1.prepare('CREATE TRIGGER expire_music AFTER INSERT ON public__performance BEGIN UPDATE fixture_clock SET ms=ms+6000;END').run();
   try{await assert.rejects(store.commit(plan,signal()),/expired playlist/i);assert.deepEqual(await logical(true),{songs:[],performances:[],links:[]});}
   finally{await d1.prepare('DROP TRIGGER expire_music').run();}
   assert.equal(await d1.prepare('SELECT count(*) n FROM app_playlist_reconcile_guard').first('n'),0);
  });
  await t.test('concurrent commits cannot duplicate a performance or merge its vocalist ownership',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();const result=await Promise.all([store.commit(plan,signal()),store.commit(plan,signal())]);
   assert.equal(result.reduce((n,v)=>n+v.inserted,0),1);assert.equal(result.reduce((n,v)=>n+v.performerLinksCreated,0),1);const output=await logical(true);assert.equal(output.performances.length,1);assert.equal(output.links.length,1);
  });
  await t.test('unknown commit acknowledgement is never replayed, even after actual commit',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();calls=0;after=async sql=>{if(sql.startsWith('INSERT INTO app_playlist_reconcile_guard'))throw Error('lost music receipt');};
   await assert.rejects(store.commit(plan,signal()),/lost music receipt/);assert.equal(calls,2);assert.equal((await logical(true)).performances.length,1);
  });
  await t.test('caller cancellation and wall-clock expiry after lookup dispatch no batch',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();const control=new AbortController();calls=0;after=async sql=>{if(sql.includes('public__song'))control.abort();};
   await assert.rejects(store.commit(plan,control.signal));assert.equal(calls,1);assert.equal((await logical(true)).songs.length,0);
   after=async sql=>{if(sql.includes('public__song'))f.now+=6000;};calls=0;await assert.rejects(store.commit(plan,signal()),/expired|deadline/i);assert.equal(calls,1);assert.equal((await logical(true)).songs.length,0);
  });
  await t.test('input bounds, malformed receipts and oversize SQL projections fail without catalog writes',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();calls=0;
   for(const bad of [Array.from({length:201},()=>plan[0]),[{...plan[0],performerIds:[id(999),'invalid']}],[{...plan[0],candidate:{...plan[0].candidate,title:'x'.repeat(1100000)}}]])await assert.rejects(store.commit(bad,signal()),/bound|invalid/i);
   assert.equal(calls,0);mutate=(out,sql)=>sql.includes('public__song')?{...out,results:[]}:out;await assert.rejects(store.commit(plan,signal()),/receipt|bound|acknowledg/i);assert.equal((await logical(true)).songs.length,0);
   mutate=null;await assert.rejects(d1.prepare('UPDATE public__stream SET title=? WHERE id=?').bind('x'.repeat(140000),id(1001)).run(),/search source text\/profile bound/);
   await d1.prepare('UPDATE public__stream SET thumbnail_url=? WHERE id=?').bind('x'.repeat(140000),id(1001)).run();await assert.rejects(store.candidates([vid(1)],signal()),/bound|receipt/i);
   await assert.rejects(d1.prepare('UPDATE public__channel SET aliases=? WHERE id=?').bind(JSON.stringify(['x'.repeat(140000)]),id(1)).run(),/search source text\/profile bound/);
   // One channel's indexed names stay within 65,536 bytes; three such channels still exceed the 131,072-byte roster read.
   for(const n of [1,2,3]){if(n>1)await d1.prepare('INSERT INTO public__channel(id,slug,display_name,primary_platform,review_status,is_active)VALUES(?,?,?,?,?,1)').bind(id(n),'roster-'+n,'Roster '+n,'youtube','approved').run();await d1.prepare('UPDATE public__channel SET aliases=? WHERE id=?').bind(JSON.stringify(Array.from({length:16},()=>'x'.repeat(4000))),id(n)).run();}
   await assert.rejects(store.roster(signal()),/bound|receipt/i);assert.equal((await logical(true)).songs.length,0);
  });
  await t.test('the command byte gate counts repeated bound values across the atomic batch',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare();
   plan[0].candidate.title='x'.repeat(600000);calls=0;
   await assert.rejects(store.commit(plan,signal()),/command byte bound/i);assert.equal(calls,1);assert.equal((await logical(true)).songs.length,0);
  });
  await t.test('missing native text profile cannot create a new song identity',async()=>{
   await reset();await stream(1);videos=[vid(1)];const plan=await prepare(),empty=await mf.getD1Database('UNINITIALIZED');
   await empty.prepare('CREATE TABLE public__song(id TEXT,canonical_title TEXT)').run();
   await empty.prepare('CREATE TABLE app_postgres_lower(scalar INTEGER,mapped TEXT)').run();
   await empty.prepare('CREATE TABLE app_postgres_text_profile(id TEXT)').run();
   const uninitialized=r.createD1MusicPlaylistStore(empty,{textProfile:r.POSTGRES_TEXT_PROFILE.id,quotaSnapshot:quota.snapshot});
   await assert.rejects(uninitialized.commit(plan,signal()),/profile|receipt|bound/i);assert.equal(await empty.prepare('SELECT count(*) n FROM public__song').first('n'),0);
  });
  await t.test('throttle, missing control and lost native admission prevent real provider HTTP',async()=>{
   await reset();await r.runSyncMusicPlaylist({signal:signal(),store:{...store,quotaSnapshot:async()=>({mode:'emergency',unitsUsed:59999,limit:60000})}});assert.equal(f.requests.length,0);
   await reset();await d1.prepare('DELETE FROM public__youtube_status_control').run();await run();assert.equal(f.requests.length,0);
   await reset();after=async sql=>{if(sql.includes('app_youtube_admission'))throw Error('lost admission receipt');};await assert.rejects(run());assert.equal(f.requests.length,0);
  });
  await t.test('incomplete provider pages cannot publish a partial music catalog',async()=>{
   await reset();await stream(1);videos=[vid(1)];http=async u=>u.pathname.endsWith('/playlistItems')?Response.json({items:[],pageInfo:{totalResults:1}}):null;
   await assert.rejects(run(),/incomplete/i);assert.equal((await logical(true)).songs.length,0);assert.equal(f.pgCalls,0);
  });
  await t.test('200-video actual job keeps five prepaid provider requests and bounded database usage',async()=>{
   await reset();await person(2);for(let i=1;i<=200;i++)await stream(i,{title:'Song '+i+' / Talent1 × Talent2'});videos=Array.from({length:230},(_,i)=>vid(i+1));
   await run();await quota.drain();assert.equal(f.requests.length,5);assert.equal(summary().inspected,200);assert.equal(summary().inserted,200);assert.equal(summary().songsCreated,200);assert.equal(summary().performerLinksCreated,400);assert.equal(f.pgCalls,0);
   assert.ok(calls<=12);assert.ok(bytes<180000);assert.ok(reads<50000);assert.ok(writes<12000);t.diagnostic(JSON.stringify({case:'200-video-actual-music-job',calls,responseBytes:bytes,rowsRead:reads,rowsWritten:writes,providerRequests:f.requests.length}));
  });
  await t.test('default caller retains the PostgreSQL source behavior',async()=>{
   await reset();await stream(1);videos=[vid(1)];await oracle(()=>r.runSyncMusicPlaylist({signal:signal()}));assert.ok(f.pgCalls>0);assert.equal((await logical(false)).performances.length,1);assert.equal((await logical(true)).performances.length,0);
  });
  await t.test('provider quota denial leaves the attempt charged and publishes no catalog rows',async()=>{
   await reset();videos=[vid(1)];http=async()=>Response.json({error:{code:403,errors:[{reason:'quotaExceeded'}],message:'quota exhausted'}},{status:403});
   await assert.rejects(run(),/quota/i);assert.equal(f.requests.length,1);assert.equal(await d1.prepare("SELECT ordinary FROM public__youtube_admission_day WHERE usage_date='2026-09-28'").first('ordinary'),1);assert.equal((await logical(true)).songs.length,0);
  });
 }finally{await quota?.drain();await pg?.close();await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
