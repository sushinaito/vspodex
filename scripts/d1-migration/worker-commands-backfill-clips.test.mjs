// backfill-clips: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - a full-history walk hands the shared ingest more than the daily poll's
//    50 uploads in one call; splitting the call would change the channel's
//    language vote, so the native store must accept the whole walk while its
//    database reads stay 50 ids each;
//  - every upload page, enrichment and source lookup is debited on the shared
//    native ledger before dispatch;
//  - the channel selection, attribution, talent links, channel update and
//    orphan repair must match the source; a re-run adds nothing;
//  - a failed clip write stops that channel exactly as in the source and is
//    not retried;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHarness,assertFrozen,id,ADMISSION_EXPORTS,LEDGER_TABLES,quotaModule,seedNativeLedger,nativeAdmission,sourceAdmission,ledger,youtubeApi} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'backfill-clips':'4319e298511050ef887237cbdf23ebb370f984bffebf51ba0fa52283c8a7ebcc'});
const tables=['channel','channel_platform_link','stream','stream_collaborator','clip_channel','clip_video','clip_video_talent'];
const ARGV=['node','worker','backfill-clips'];
const uc=n=>'UC'+String(n).padStart(22,'0'),uu=n=>'UU'+String(n).padStart(22,'0'),vid=n=>'c'+String(n).padStart(10,'0'),src=n=>'s'+String(n).padStart(10,'0');
const LICENCE='ぶいすぽっ！許諾番号：12712';

test('backfill-clips native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode;
 const h=await createHarness({name:'worker-backfill-clips',tables,d1Only:LEDGER_TABLES,extraSchema:workerCommandsSchemaStatements,
  modules:[quotaModule,{filter:/clip-language-model$/,contents:'export async function predictClipLanguage(){return [];}'}],entry:`
  export {createD1ClipBackfillStore} from './apps/worker/src/lib/commands/d1-clip-backfill.ts';
  export {createD1ClipJobsStore} from './apps/worker/src/lib/clip/d1-jobs.ts';
  export {resetClipAliasCache} from './apps/worker/src/lib/clip/talent.ts';
  export {runBackfillClips as run} from './apps/worker/src/cli/backfill-clips.ts';
  export {runBackfillClips as original} from 'source:backfill-clips';
  ${ADMISSION_EXPORTS}`});
 const {r,f,d1,pg,put,meter,meters,hooks,source,drain}=h;
 const signal=()=>new AbortController().signal;
 let quota;
 const store=()=>r.createD1ClipBackfillStore(h.binding,r.createD1ClipJobsStore(h.binding));
 const original=async(...flags)=>{process.argv=[...ARGV,...flags];sourceAdmission(h);r.resetClipAliasCache();await source(()=>r.original({signal:signal()}));return drain();};
 const native=async(...flags)=>{process.argv=[...ARGV,...flags];quota=nativeAdmission(h);f.pgCalls=0;await r.run({signal:signal(),store:store()});await quota.drain();assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 const state=async()=>{
  const clips=await h.readBoth('clip_video',{order:'platform_video_id',omit:['id']});
  const talents={target:(await d1.prepare('SELECT v.platform_video_id,t.channel_id,t.is_primary,t.published_at FROM public__clip_video_talent t JOIN public__clip_video v ON v.id=t.clip_video_id ORDER BY 1,2').all()).results.map(x=>({...x,is_primary:!!x.is_primary})),
   source:(await pg.query(`SELECT v.platform_video_id,t.channel_id,t.is_primary,to_char(t.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_at FROM clip_video_talent t JOIN clip_video v ON v.id=t.clip_video_id ORDER BY 1,2`)).rows};
  const channels=await h.readBoth('clip_channel',{order:'id'});
  return {target:{clips:clips.target,talents:talents.target,channels:channels.target},source:{clips:clips.source,talents:talents.source,channels:channels.source}};
 };
 const same=async()=>{const s=await state();assert.deepEqual(s.target,s.source);return s.target;};
 const both=async(...flags)=>{const expected=await original(...flags);meter();const before=await ledger(h);const actual=await native(...flags);assert.deepEqual(actual,expected);
  const after=await ledger(h);assert.equal(after.ordinary-before.ordinary,actual.requests.length,'every provider request was admitted on the ledger');return {...actual,rows:await same()};};
 const done=out=>out.logs.find(line=>line[1]==='backfill-clips: done')?.[2];

 let y;
 const upload=(n,description,over={})=>({videoId:vid(n),title:'切り抜き '+n,description,publishedAt:new Date(Date.parse('2026-09-20T00:00:00Z')-n*3600000).toISOString(),...over});
 const detail=(n,description,over={})=>({id:vid(n),snippet:{title:'切り抜き '+n,description,channelId:uc(90),publishedAt:new Date(Date.parse('2026-09-20T00:00:00Z')-n*3600000).toISOString(),defaultLanguage:'ja',defaultAudioLanguage:'ja'},contentDetails:{duration:'PT'+(30+n%90)+'S'},player:{embedHtml:n%3?'width="360" height="640"':'width="640" height="360"'},statistics:{viewCount:String(n*10)},...over});
 const seed=async({uploads=120}={})=>{
  await h.reset();await seedNativeLedger(h);y=youtubeApi(f);
  await put('channel',[1,2,3].map(n=>({id:id(n),slug:'talent-'+n,display_name:['夢野あかり','花芽すみれ','小森めと'][n-1],primary_platform:'youtube',review_status:'approved',is_active:true,aliases:[['あかり'],['すみれ'],['めと']][n-1],created_at:h.now,updated_at:h.now})));
  await put('channel_platform_link',[1,2,3].map(n=>({id:id(10+n),channel_id:id(n),platform:'youtube',platform_channel_id:uc(n),discovered_at:h.now})));
  await put('stream',Array.from({length:20},(_,n)=>({id:id(100+n),channel_id:id(1+n%2),platform:'youtube',platform_video_id:src(n),title:'配信 '+n,status:'ended',created_at:h.now,updated_at:h.now})));
  await put('stream_collaborator',[{id:id(300),stream_id:id(101),raw_name:'小森めと',matched_channel_id:id(3),confidence:1,review_status:'approved',source:'llm',created_at:h.now}]);
  const channel=(n,over={})=>({id:id(500+n),platform:'youtube',platform_channel_id:uc(50+n),display_name:'clipper '+n,review_status:'approved',uploads_playlist_id:uu(50+n),created_at:'2026-0'+(1+n)+'-01T00:00:00.000000Z',updated_at:h.now,...over});
  await put('clip_channel',[channel(1),channel(2,{uploads_playlist_id:null}),channel(3,{review_status:'pending'}),channel(4,{created_at:'2026-01-15T00:00:00.000000Z'})]);
  // Already stored: current-version rows skip enrichment, stale ones are refreshed.
  await put('clip_video',[{id:id(700),clip_channel_id:id(501),platform:'youtube',platform_video_id:vid(3),title:'stored',description:LICENCE,source_platform_video_id:src(3),status:'visible',created_at:h.now,updated_at:h.now},
   {id:id(701),clip_channel_id:id(501),platform:'youtube',platform_video_id:vid(70),title:'orphan',description:LICENCE,source_platform_video_id:src(19),status:'visible',created_at:h.now,updated_at:h.now}]);
  // Channel 1: a long history. Most clips cite a roster stream; some cite nothing, some an unknown stream.
  const history=Array.from({length:uploads},(_,n)=>{
   const text=n%10===7?LICENCE+'\nno source link':n%10===8?LICENCE+'\n元配信 https://www.youtube.com/watch?v=unknown'+String(n).padStart(4,'0'):LICENCE+'\n元配信 https://www.youtube.com/watch?v='+src(n%20);
   return upload(n,text);
  });
  y.uploads.set(uu(51),history);for(const u of history)y.videos.set(u.videoId,detail(Number(u.videoId.slice(1)),u.description));
  y.uploads.set(uu(52),[upload(900,LICENCE+'\n元配信 https://www.youtube.com/watch?v='+src(1))]);y.videos.set(vid(900),detail(900,LICENCE+'\n元配信 https://www.youtube.com/watch?v='+src(1)));
  y.uploads.set(uu(54),[]);
  // An unknown source resolves to a channel outside the roster; a title naming a member keeps it.
  y.videos.set('unknown0008',{id:'unknown0008',snippet:{title:'他の配信',channelId:uc(99),channelTitle:'someone'}});
 };
 try{
  await t.test('full history: same clips, talents, channel updates, logs and provider requests',async()=>{
   await seed();const out=await both();
   assert.deepEqual(done(out),{inserted:95,skippedNoSource:12,skippedNotRoster:12,reattributed:2},'both stored orphans now have their source stream');
   assert.equal(out.rows.clips.length,2+95);assert.deepEqual(out.revalidations,[['clips']]);
   assert.equal(out.rows.talents.filter(x=>x.channel_id===id(3)).length,7,'the approved collaborator of stream 101 is linked on its six clips and on clipper 2\'s');
   assert.ok(out.requests.filter(x=>x.startsWith('/playlistItems')).length>=3,'the walk pages the uploads playlist');
   t.diagnostic(JSON.stringify({case:'history120',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,providerRequests:out.requests.length}));
  });
  await t.test('re-run adds nothing; --channel and --limit select the same channels',async()=>{
   await seed();await both();const again=await both();assert.equal(done(again).inserted,0);assert.deepEqual(again.revalidations,[]);
   await seed();const one=await both('--channel',uc(52));assert.equal(done(one).inserted,1);assert.ok(!one.requests.some(x=>x.includes(uu(51))));
   await seed();const limited=await both('--limit','1','--max-videos','60');assert.equal(one.logs.filter(line=>line[1]==='backfill-clips: channel done').length,1);
   assert.equal(limited.logs.find(line=>line[1]==='backfill-clips: starting')[2].channels,1);
  });
  await t.test('quota: the throttle refuses to start, and an exhausted ledger stops the walk without dispatch',async()=>{
   await seed();await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=48500').run();f.state.sourceQuota={mode:'stop',unitsUsed:48500};
   const refused=await both();assert.deepEqual(refused.requests,[]);assert.equal(refused.logs[0][1],'backfill-clips: refusing to start, quota throttle engaged');
   // The ledger fills up after the first admitted request: the next admission is denied before any HTTP.
   await seed();let filled=false;hooks.after=async(sql,value)=>{if(sql==='batch'&&value.length===3&&!filled){filled=true;await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=50680').run();}};
   const denied=await native();hooks.after=null;assert.equal(denied.requests.length,1,'one admitted request, then denial without HTTP');
   assert.ok(denied.logs.some(line=>line[1]==='backfill-clips: quota exhausted, stopping'));assert.equal((await ledger(h)).ordinary,50680);
  });
  await t.test('a failed clip write stops that channel and is not retried',async()=>{
   await seed();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__clip_video WHEN NEW.platform_video_id='"+vid(5)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   let out;try{meter();out=await native();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   // The source's per-channel catch reports it and moves on to the next channel; nothing is retried.
   assert.deepEqual(out.logs.filter(line=>line[0]==='error').map(line=>[line[1],line[3].clipChannelId]),[['backfill-clips: channel failed',id(501)]]);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video WHERE platform_video_id=?').bind(vid(5)).first()).n,0);
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_video WHERE platform_video_id=?').bind(vid(900)).first()).n,1,'the next channel still ran');
   assert.equal(meters.queries.filter(sql=>/insert into "public__clip_video"/i.test(sql)).length,5+1,'clips 0-4 of channel 1 (5 fails once), then channel 2');assert.equal(f.pgCalls,0);
  });
  await t.test('the walk reads stay bounded among thousands of unrelated clips',async()=>{
   await seed({uploads:60});
   await put('clip_video',Array.from({length:3000},(_,n)=>({id:id(20000+n),clip_channel_id:id(504),platform:'youtube',platform_video_id:'x'+String(n).padStart(10,'0'),title:'unrelated',description:'d',status:'visible',created_at:h.now,updated_at:h.now})));
   const out=await both();assert.equal(done(out).inserted,48);
   t.diagnostic(JSON.stringify({case:'history60Among3000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   assert.ok(meters.reads<8000,'backfill read '+meters.reads+' rows beside 3,000 unrelated clips');
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();const expected=await original();const rows=(await state()).source;
   await seed();process.argv=[...ARGV];sourceAdmission(h);r.resetClipAliasCache();meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);
   assert.deepEqual((await state()).source,rows);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await assert.rejects(r.run({signal:signal(),store:{}}),/complete clip backfill store/);drain();
  });
 }finally{await quota?.drain();process.argv=savedArgv;process.exitCode=savedExit;await h.dispose();}
});
