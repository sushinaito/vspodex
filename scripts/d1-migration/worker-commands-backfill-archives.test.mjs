// backfill-archives: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - a channel's archive can exceed the native ingest command's 1,000-row /
//    1 MiB bound; it is split into several commands whose combined effect and
//    counts equal the source's single snapshot write;
//  - the source writes one channel's snapshot in ONE transaction: a refusal in
//    any later command must leave no stream, status history, notification,
//    viewer sample or channel metadata of that snapshot committed (review r1);
//  - an unacknowledged staging or apply call is never retried, and staging
//    alone has no application effect;
//  - a native archive is bounded to what one atomic apply holds: the native
//    walk defaults to that bound and refuses a larger ARCHIVE_MAX_VIDEOS
//    before any provider or database request (documented deviation from the
//    source's 10,000 default; archives inside the bound fetch the same pages);
//  - every channels/playlistItems/videos request is debited on the shared
//    native ledger before dispatch;
//  - a provider failure is reported per channel exactly as in the source, but
//    an uncertain database outcome stops the run before the next channel's
//    provider requests and is never retried;
//  - a re-run is an idempotent upsert;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHarness,assertFrozen,id,catalog,ADMISSION_EXPORTS,QUOTA_DAY,quotaModule,nativeAdmission,sourceAdmission,ledger,youtubeApi} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'backfill-archives':'d41e7bce4bb427a6b1d0c033cda1ba731fb3e9dee30dd119c0cc7cf8f6972f0d'});
const tables=['channel','channel_platform_link','stream','stream_status_history','stream_viewer_snapshot','notification_outbox','youtube_status_control'];
const ARGV=['node','worker','backfill-archives'];
// Largest archive one atomic native apply holds (see d1-archive-backfill.ts).
const MAX_VIDEOS=2500;
// The frozen source inserts a snapshot's streams in ONE statement with 18 bind parameters each: PostgreSQL
// (postgres.js, 65,534 parameters) refuses more than 3,640 streams, and the PGlite oracle (32,767) more than 1,820.
const ORACLE_MAX_STREAMS=1820;
const uc=n=>'UC'+String(n).padStart(22,'0'),uu=n=>'UU'+String(n).padStart(22,'0'),vid=(c,n)=>('v'+c+'_'+String(n).padStart(4,'0')).padEnd(11,'x');
const iso=hours=>new Date(Date.parse('2026-09-29T06:00:00Z')-hours*3600000).toISOString();

test('backfill-archives native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode,savedEnv={max:process.env.ARCHIVE_MAX_VIDEOS,slug:process.env.ARCHIVE_CHANNEL_SLUG};
 const h=await createHarness({name:'worker-backfill-archives',tables,d1Only:['youtube_admission_day','youtube_quota_usage','youtube_status_frame'],extraSchema:workerCommandsSchemaStatements,modules:[quotaModule],
  prelude:async pg=>{
   const migration=readFileSync(new URL('../../packages/db/migrations/0098_snapshot_writer_locking.sql',import.meta.url),'utf8');
   for(const name of ['lock_channel_snapshot','youtube_snapshot_state_v2']){
    const fn=migration.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?END \\$\\$;'))?.[0];assert.ok(fn,name);await pg.exec(fn);
    assert.equal((await pg.query('SELECT md5(pg_get_functiondef(oid)) AS hash FROM pg_proc WHERE proname=$1',[name])).rows[0].hash,catalog.functions.find(f=>f.name===name&&f.schema==='public').definitionMd5);
   }
  },entry:`
  export {createD1ArchiveBackfillStore} from './apps/worker/src/lib/commands/d1-archive-backfill.ts';
  export {runBackfillArchives as run} from './apps/worker/src/cli/backfill-archives.ts';
  export {runBackfillArchives as original} from 'source:backfill-archives';
  ${ADMISSION_EXPORTS}`});
 const {r,f,d1,pg,put,meter,meters,hooks,source,drain}=h;
 const signal=()=>new AbortController().signal;
 let quota,firstChunk;
 const store=()=>r.createD1ArchiveBackfillStore(h.binding,firstChunk?{firstChunk}:{});
 const original=async()=>{process.argv=[...ARGV];sourceAdmission(h);await source(()=>r.original({signal:signal()}));return drain();};
 // The one documented log difference: without ARCHIVE_MAX_VIDEOS the native walk starts at its atomic bound.
 const unbound=out=>({...out,logs:out.logs.map(line=>{
  if(line[1]!=='backfill: starting'||process.env.ARCHIVE_MAX_VIDEOS!==undefined)return line;
  assert.equal(line[2].maxVideos,MAX_VIDEOS,'the native default walk is the atomic bound');return [line[0],line[1],{...line[2],maxVideos:10000}];
 })});
 const native=async()=>{process.argv=[...ARGV];quota=nativeAdmission(h);f.pgCalls=0;await r.run({signal:signal(),store:store()});await quota.drain();assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return unbound(drain());};
 const stored=async()=>{const all=async q=>(await d1.prepare(q).all()).results;
  return {streams:await all('SELECT * FROM public__stream ORDER BY platform_video_id'),history:await all('SELECT * FROM public__stream_status_history ORDER BY stream_id,transitioned_at'),
   outbox:await all('SELECT * FROM public__notification_outbox ORDER BY stream_id,kind'),viewers:await all('SELECT * FROM public__stream_viewer_snapshot ORDER BY stream_id,sampled_at'),
   channel:await d1.prepare('SELECT * FROM public__channel WHERE id=?').bind(id(1)).first()};};
 const count=async q=>(await d1.prepare(q).first()).n;
 const stamp=c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
 const state=async()=>{
  const streams=await h.readBoth('stream',{order:'platform_video_id',omit:['id','title_observed_at']});
  const channels=await h.readBoth('channel',{order:'id'});
  const side=async(q,p)=>({target:(await d1.prepare(q).all()).results,source:(await pg.query(p)).rows});
  const history=await side('SELECT s.platform_video_id,h.from_status,h.to_status,h.transitioned_at FROM public__stream_status_history h JOIN public__stream s ON s.id=h.stream_id ORDER BY 1,2,3',
   'SELECT s.platform_video_id,h.from_status::text,h.to_status::text,'+stamp('h.transitioned_at')+' AS transitioned_at FROM stream_status_history h JOIN stream s ON s.id=h.stream_id ORDER BY 1,2,3');
  const outbox=await side('SELECT s.platform_video_id,o.kind,o.created_at FROM public__notification_outbox o JOIN public__stream s ON s.id=o.stream_id ORDER BY 1,2',
   'SELECT s.platform_video_id,o.kind,'+stamp('o.created_at')+' AS created_at FROM notification_outbox o JOIN stream s ON s.id=o.stream_id ORDER BY 1,2');
  const viewers=await side('SELECT s.platform_video_id,v.viewers FROM public__stream_viewer_snapshot v JOIN public__stream s ON s.id=v.stream_id ORDER BY 1',
   'SELECT s.platform_video_id,v.viewers FROM stream_viewer_snapshot v JOIN stream s ON s.id=v.stream_id ORDER BY 1');
  return {target:{streams:streams.target,channels:channels.target,history:history.target,outbox:outbox.target,viewers:viewers.target},source:{streams:streams.source,channels:channels.source,history:history.source,outbox:outbox.source,viewers:viewers.source}};
 };
 const same=async()=>{const s=await state();assert.deepEqual(s.target,s.source);return s.target;};
 const both=async()=>{const expected=await original();meter();const before=await ledger(h);const actual=await native();assert.deepEqual(actual,expected);
  const after=await ledger(h);assert.equal(after.ordinary-before.ordinary,actual.requests.length,'every provider request was admitted on the ledger');return {...actual,rows:await same()};};
 const done=out=>out.logs.find(line=>line[1]==='backfill: done')?.[2];

 let y;
 const video=(c,n,kind)=>{
  const base={id:vid(c,n),snippet:{title:'配信 '+c+'-'+n,description:(kind==='long'?'説明'.repeat(1800):'説明 '+n),channelId:uc(c),thumbnails:{high:{url:'https://i.ytimg.com/vi/'+vid(c,n)+'/hq.jpg'}}}};
  if(kind==='vod')return base;
  if(kind==='live')return {...base,liveStreamingDetails:{scheduledStartTime:iso(2),actualStartTime:iso(1),concurrentViewers:'321'}};
  if(kind==='scheduled')return {...base,liveStreamingDetails:{scheduledStartTime:iso(-5)}};
  return {...base,liveStreamingDetails:{scheduledStartTime:iso(n+3),actualStartTime:iso(n+2),actualEndTime:iso(n)}};
 };
 const seed=async({count=130,long=false,vods=true}={})=>{
  await h.reset();y=youtubeApi(f);
  await put('youtube_status_control',[{id:true,mode:'fallback',generation:1,strict_since:QUOTA_DAY,entered_at:h.now}]);
  await h.putNative('youtube_status_frame',[{id:true,last_frame:-1,cursor_video:''}]);await h.putNative('youtube_admission_day',[{usage_date:QUOTA_DAY,ordinary:0,status:0,search:0}]);
  const channel=(n,over={})=>({id:id(n),slug:'talent-'+n,display_name:'Talent '+n,primary_platform:'youtube',review_status:'approved',is_active:true,created_at:h.now,updated_at:h.now,...over});
  await put('channel',[channel(1),channel(2),channel(3),channel(4,{is_active:false}),channel(5,{review_status:'pending'}),channel(6)]);
  await put('channel_platform_link',[1,2,3,4,5].map(n=>({id:id(10+n),channel_id:id(n),platform:'youtube',platform_channel_id:uc(n),discovered_at:h.now})).concat([{id:id(16),channel_id:id(6),platform:'twitch',platform_channel_id:'tw6',discovered_at:h.now}]));
  // Channel 1: a long archive of ended broadcasts, a few plain VODs, one live and one scheduled stream.
  const uploads=Array.from({length:count},(_,n)=>n);
  y.channels.set(uc(1),{id:uc(1),title:'Talent One',description:'チャンネル説明',avatar:'https://yt3.ggpht.com/one',banner:'https://yt3.ggpht.com/banner-one',uploads:uu(1)});
  y.uploads.set(uu(1),uploads.map(n=>({videoId:vid(1,n)})));
  for(const n of uploads)y.videos.set(vid(1,n),video(1,n,n===0?'live':n===1?'scheduled':vods&&n%9===4?'vod':long?'long':'ended'));
  // Channel 2 is gone upstream; channel 3 has an empty uploads playlist.
  y.channels.set(uc(3),{id:uc(3),title:'Talent Three',description:null,uploads:uu(3)});y.uploads.set(uu(3),[]);
  // Already stored: one row the archive refreshes, one that is not in the archive and must stay untouched.
  await put('stream',[{id:id(900),channel_id:id(1),platform:'youtube',platform_video_id:vid(1,5),title:'old title',status:'live',created_at:h.now,updated_at:h.now,actual_start_at:'2026-09-20T00:00:00.000000Z'},
   {id:id(901),channel_id:id(1),platform:'youtube',platform_video_id:'notinarchiv',title:'still live',status:'live',created_at:h.now,updated_at:h.now,actual_start_at:'2026-09-29T05:00:00.000000Z'}]);
 };
 try{
  delete process.env.ARCHIVE_MAX_VIDEOS;delete process.env.ARCHIVE_CHANNEL_SLUG;
  await t.test('archives: same streams, transitions, notifications, channel metadata and logs',async()=>{
   await seed();const out=await both();
   // 116 broadcasts (14 of the 130 uploads are plain VODs); one was already stored. Every new row is a transition from nothing.
   assert.deepEqual(done(out),{channels:3,inserted:115,updated:1,transitions:116,failed:1});
   assert.ok(out.logs.some(line=>line[0]==='error'&&line[1]==='backfill: channel failed'&&line[3].slug==='talent-2'));
   assert.equal(out.rows.streams.find(s=>s.platform_video_id==='notinarchiv').status,'live','orphan reconciliation stays off');
   t.diagnostic(JSON.stringify({case:'archive130',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,providerRequests:out.requests.length}));
  });
  await t.test('re-run is an idempotent upsert',async()=>{
   // Both runs happen at the one pinned instant, where PostgreSQL's (stream, sampled_at) key would drop a
   // second viewer sample that the native writer places one microsecond later. Real runs are minutes
   // apart, so the first run's samples are cleared on both sides.
   await seed();await both();await pg.exec('DELETE FROM stream_viewer_snapshot');await d1.prepare('DELETE FROM public__stream_viewer_snapshot').run();const again=await both();assert.deepEqual(done(again),{channels:3,inserted:0,updated:116,transitions:0,failed:1});
  });
  await t.test('an archive above the ingest command bound is staged as several commands and applied once with the same result',async()=>{
   await seed({count:260,long:true});const out=await both();assert.equal(done(out).inserted,230);
   const commands=meters.queries.filter(sql=>/INSERT INTO app_archive_stage/.test(sql)).length;assert.ok(commands>=3,'a 1 MiB+ archive took '+commands+' commands');
   assert.equal(meters.queries.filter(sql=>/INSERT INTO app_archive_apply/.test(sql)).length,1,'one atomic apply');
   firstChunk=7;await seed();const expected=await original();const paged=await native();firstChunk=undefined;assert.deepEqual(paged,expected);await same();
   assert.equal(await count('SELECT count(*) n FROM app_archive_stage'),0,'an applied archive leaves nothing staged');
  });
  await t.test('a refusal in a later command leaves nothing of the channel snapshot committed',async()=>{
   // 290 uploads hold 258 broadcasts: two ingest commands at the 250-stream bound. The source writes the whole
   // channel in one transaction, so a stream refused in the second command must also undo the first.
   await seed({count:290});const before=await stored();
   await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__stream WHEN NEW.platform_video_id='"+vid(1,289)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   try{process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/fixture failure/);await quota.drain();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   drain();const after=await stored();
   assert.deepEqual({streams:after.streams.length,history:after.history.length,description:after.channel.description,media:after.channel.media_refreshed_at},
    {streams:before.streams.length,history:before.history.length,description:before.channel.description,media:before.channel.media_refreshed_at},'stream rows, status history and channel metadata');
   assert.deepEqual(after,before,'no effect of the channel snapshot is committed');
   // A rerun replaces what the failed run staged and applies the whole archive.
   const out=await both();assert.deepEqual(done(out),{channels:3,inserted:257,updated:1,transitions:258,failed:1});
   assert.equal(await count('SELECT count(*) n FROM app_archive_stage'),0,'nothing stays staged');
   t.diagnostic(JSON.stringify({case:'archive290',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,providerRequests:out.requests.length}));
  });
  await t.test('an unacknowledged staging or apply call of a long archive is never retried',async()=>{
   let current=[];const attempt=async()=>{process.argv=[...ARGV];quota=nativeAdmission(h);meter();try{await r.run({signal:signal(),store:store()});}finally{await quota.drain();hooks.before=hooks.after=null;drain();}};
   // Staging alone has no application effect: a lost staging answer stops the run before any apply.
   await seed({count:290});hooks.before=(sql,list)=>{current=sql==='batch'?list:[sql];};
   hooks.after=sql=>{if(sql==='batch'&&current.some(q=>/INSERT INTO app_archive_stage/.test(q)))throw Error('lost staging acknowledgement');};
   await assert.rejects(attempt(),/lost staging acknowledgement/);
   assert.equal(meters.queries.filter(q=>/app_archive_apply/.test(q)).length,0,'no apply after an unknown staging outcome');
   assert.equal(await count('SELECT count(*) n FROM public__stream'),2,'nothing applied');
   // The apply's answer is lost after it committed: the run stops, names the operation, and is not retried.
   await seed({count:290});hooks.before=(sql,list)=>{current=sql==='batch'?list:[sql];};
   hooks.after=sql=>{if(sql==='batch'&&current.some(q=>/INSERT INTO app_archive_apply/.test(q)))throw Error('lost apply acknowledgement');};
   await assert.rejects(attempt(),error=>/lost apply acknowledgement/.test(error.message)&&/reconcile/i.test(error.message)&&/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(error.message));
   assert.equal(meters.queries.filter(q=>/INSERT INTO app_archive_apply/.test(q)).length,1,'an unknown apply is never retried');
   // Reconciliation: the apply removes its staged commands in the same transaction, so none left means it committed.
   assert.equal(await count('SELECT count(*) n FROM app_archive_stage'),0);assert.equal(await count('SELECT count(*) n FROM public__stream'),259);
   assert.equal(f.pgCalls,0);
  });
  await t.test('one channel archive is bounded to what a single atomic apply holds',async()=>{
   assert.equal(store().maxArchiveVideos,MAX_VIDEOS);
   // Above the bound the native command refuses before any provider or database request.
   await seed();process.env.ARCHIVE_MAX_VIDEOS=String(MAX_VIDEOS+1);process.argv=[...ARGV];quota=nativeAdmission(h);meter();
   try{await assert.rejects(r.run({signal:signal(),store:store()}),/ARCHIVE_MAX_VIDEOS/);}finally{delete process.env.ARCHIVE_MAX_VIDEOS;await quota.drain();}
   assert.deepEqual(drain().requests,[]);assert.equal(meters.calls,0,'no database request');
   // The store refuses a larger snapshot itself, before writing anything.
   const plain=n=>({platformVideoId:'p'+String(n).padStart(10,'0'),title:'t',description:null,status:'ended',scheduledStartAt:null,actualStartAt:null,actualEndAt:null,
    concurrentViewers:null,thumbnailUrl:null,isMembersOnly:false,hasArchive:true,gameNameRaw:null});
   meter();await assert.rejects(store().applyArchive({channelId:id(1),platform:'youtube',streams:Array.from({length:MAX_VIDEOS+1},(_,n)=>plain(n)),skipOrphanReconciliation:true}),/atomic/);
   assert.equal(meters.calls,0,'refused before any database request');
   // At the oracle's own maximum the staged apply has the source's result.
   await seed({count:ORACLE_MAX_STREAMS,vods:false});const atSource=await both();
   assert.deepEqual(done(atSource),{channels:3,inserted:ORACLE_MAX_STREAMS-1,updated:1,transitions:ORACLE_MAX_STREAMS,failed:1});
   assert.equal(meters.queries.filter(q=>/INSERT INTO app_archive_apply/.test(q)).length,1,'one atomic apply');
   // The native bound, every upload a broadcast, is past what the oracle can bind and still commits in one apply.
   await seed({count:MAX_VIDEOS,vods:false});const out=await native();
   assert.deepEqual(done(out),{channels:3,inserted:MAX_VIDEOS-1,updated:1,transitions:MAX_VIDEOS,failed:1});
   assert.equal(meters.queries.filter(q=>/INSERT INTO app_archive_apply/.test(q)).length,1,'one atomic apply');
   assert.equal(await count("SELECT count(*) n FROM public__stream WHERE channel_id='"+id(1)+"' AND platform_video_id<>'notinarchiv'"),MAX_VIDEOS);
   assert.equal(await count('SELECT count(*) n FROM app_archive_stage'),0);
   t.diagnostic(JSON.stringify({case:'archiveMax',videos:MAX_VIDEOS,calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,providerRequests:out.requests.length}));
  });
  await t.test('ARCHIVE_MAX_VIDEOS and ARCHIVE_CHANNEL_SLUG select the same work',async()=>{
   process.env.ARCHIVE_MAX_VIDEOS='60';await seed();const capped=await both();assert.equal(capped.requests.filter(x=>x.startsWith('/playlistItems')&&x.includes(uu(1))).length,2);
   delete process.env.ARCHIVE_MAX_VIDEOS;process.env.ARCHIVE_CHANNEL_SLUG='talent-3';await seed();const one=await both();assert.equal(done(one).channels,1);
   process.env.ARCHIVE_CHANNEL_SLUG='nobody';await seed();const none=await both();assert.deepEqual(none.logs,[['warn','backfill: no channels matched',{onlySlug:'nobody'}]]);
   delete process.env.ARCHIVE_CHANNEL_SLUG;
  });
  await t.test('a provider quota error stops the sweep identically; an exhausted ledger denies before dispatch',async()=>{
   await seed();let calls=0;y.intercept=(u,path)=>path==='/videos'&&++calls===2?Response.json({error:{errors:[{reason:'quotaExceeded'}]}},{status:403}):null;
   const expected=await original();calls=0;const actual=await native();assert.deepEqual(actual,expected);await same();
   assert.ok(actual.logs.some(line=>line[1]==='backfill: quota exceeded — stopping'));
   await seed();let filled=false;hooks.after=async(sql,value)=>{if(sql==='batch'&&value.length===3&&!filled){filled=true;await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50680').run();}};
   const denied=await native();hooks.after=null;assert.equal(denied.requests.length,1,'one admitted request, then denial without HTTP');
   assert.ok(denied.logs.some(line=>line[1]==='backfill: quota exceeded — stopping'));
  });
  await t.test('a failed or unacknowledged write stops the run before the next channel and is not retried',async()=>{
   await seed();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__stream WHEN NEW.platform_video_id='"+vid(1,41)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   try{process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/fixture failure/);await quota.drain();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   const failed=drain();assert.ok(!failed.requests.some(x=>x.includes(uc(2))||x.includes(uc(3))),'no provider request for later channels');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream').first()).n,2,'the failing command rolled back as a whole');
   await seed();let commits=0;hooks.after=sql=>{if(sql==='batch'&&/app_ingest_operation/.test(meters.queries.at(-2))&&++commits===1)throw Error('lost acknowledgement');};
   process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/lost acknowledgement/);await quota.drain();hooks.after=null;drain();
   assert.equal(meters.queries.filter(sql=>/INSERT INTO app_ingest_operation/.test(sql)).length,1,'an unknown outcome is never retried');assert.equal(f.pgCalls,0);
  });
  await t.test('thousands of unrelated streams stay out of the read path',async()=>{
   // Inserting a stream costs row reads in the existing search-index triggers whatever the table size, so
   // the check is that the same archive costs the same beside 3,000 unrelated streams.
   await seed({count:40});const baseline=await both();assert.equal(done(baseline).inserted,35);const reads=meters.reads,writes=meters.writes;
   await seed({count:40});
   await put('stream',Array.from({length:3000},(_,n)=>({id:id(20000+n),channel_id:id(1+n%3),platform:'youtube',platform_video_id:'u'+String(n).padStart(10,'0'),title:'unrelated '+n,status:'ended',created_at:h.now,updated_at:h.now})));
   const out=await both();assert.equal(done(out).inserted,35);
   t.diagnostic(JSON.stringify({case:'archive40Among3000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,emptyTableRowsRead:reads,emptyTableRowsWritten:writes}));
   assert.ok(Math.abs(meters.reads-reads)<200,'archive read '+meters.reads+' rows beside 3,000 unrelated streams, '+reads+' without them');
   assert.ok(Math.abs(meters.writes-writes)<50);
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();const expected=await original();const rows=(await state()).source;
   await seed();process.argv=[...ARGV];sourceAdmission(h);meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);
   assert.deepEqual((await state()).source,rows);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await assert.rejects(r.run({signal:signal(),store:{}}),/complete archive backfill store/);drain();
  });
 }finally{await quota?.drain();process.argv=savedArgv;process.exitCode=savedExit;for(const [k,v] of [['ARCHIVE_MAX_VIDEOS',savedEnv.max],['ARCHIVE_CHANNEL_SLUG',savedEnv.slug]])if(v===undefined)delete process.env[k];else process.env[k]=v;await h.dispose();}
});
