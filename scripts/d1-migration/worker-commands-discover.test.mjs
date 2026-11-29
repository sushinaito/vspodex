// discover-clip-channels: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - every YouTube request (100-unit search pages, upload and channel reads)
//    must be debited on the shared native ledger BEFORE dispatch; a denied or
//    unacknowledged admission means no HTTP request;
//  - the description scan must not ship descriptions: ids are extracted in
//    SQL, in the order the source regex would first meet them, over the same
//    5,000 newest rows;
//  - "already known" is asked about the candidates only, never by loading the
//    roster and the whole clip-channel table;
//  - a failed or unacknowledged insert stops the run (no further provider
//    request, no retry) and leaves no partial row;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHarness,assertFrozen,id,ADMISSION_EXPORTS,LEDGER_TABLES,quotaModule,seedNativeLedger,nativeAdmission,sourceAdmission,ledger,youtubeApi} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'discover-clip-channels':'b558d237e4f48c4807fa4b95190db7db01044f3e39ce8e74d5b1b6eb2a09b759'});
const tables=['channel','channel_platform_link','clip_channel','clip_video'];
const ARGV=['node','worker','discover-clip-channels'];
const uc=n=>'UC'+String(n).padStart(22,'0'),uu=n=>'UU'+String(n).padStart(22,'0');
const LICENSED='ぶいすぽっ！許諾番号：12712\n元配信 https://www.youtube.com/watch?v=source00123';
const stamp=n=>new Date(Date.parse('2026-09-01T00:00:00Z')-n*60000).toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');

test('discover-clip-channels native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode;
 const h=await createHarness({name:'worker-discover',tables,d1Only:LEDGER_TABLES,extraSchema:workerCommandsSchemaStatements,modules:[quotaModule],entry:`
  export {createD1ClipDiscoveryStore} from './apps/worker/src/lib/commands/d1-clip-discovery.ts';
  export {createD1ClipJobsStore} from './apps/worker/src/lib/clip/d1-jobs.ts';
  export {runDiscoverClipChannels as run} from './apps/worker/src/cli/discover-clip-channels.ts';
  export {runDiscoverClipChannels as original} from 'source:discover-clip-channels';
  ${ADMISSION_EXPORTS}`});
 const {r,f,d1,put,same,meter,meters,hooks,source,drain}=h;
 const signal=()=>new AbortController().signal;
 let quota;
 const store=()=>r.createD1ClipDiscoveryStore(h.binding,r.createD1ClipJobsStore(h.binding));
 const original=async(...flags)=>{process.argv=[...ARGV,...flags];sourceAdmission(h);await source(()=>r.original({signal:signal()}));return drain();};
 const native=async(...flags)=>{process.argv=[...ARGV,...flags];quota=nativeAdmission(h);f.pgCalls=0;await r.run({signal:signal(),store:store()});await quota.drain();assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 /** Same flags, same provider data, same seeded rows: identical output, requests and rows. */
 const both=async(...flags)=>{const expected=await original(...flags);meter();const before=await ledger(h);const actual=await native(...flags);assert.deepEqual(actual,expected);await same('clip_channel',{order:'platform_channel_id',omit:['id']});
  // Every request the command made was admitted on the shared ledger first.
  const after=await ledger(h),searches=actual.requests.filter(x=>x.startsWith('/search')).length;
  assert.equal(after.search-before.search,searches);assert.equal(after.ordinary-before.ordinary,actual.requests.length-searches);return actual;};
 const done=out=>out.logs.find(line=>line[1]==='discover-clip-channels: done')?.[2];
 const complete=out=>out.logs.find(line=>line[1]==='discover-clip-channels: search complete')?.[2];

 const channel=(n,slug)=>({id:id(n),slug,display_name:slug,primary_platform:'youtube',review_status:'approved',created_at:h.now,updated_at:h.now});
 const clipChannel=(n,key,over={})=>({id:id(n),platform:'youtube',platform_channel_id:key,display_name:'known '+n,review_status:'approved',created_at:h.now,updated_at:h.now,...over});
 const clip=(n,description,over={})=>({id:id(1000+n),clip_channel_id:id(100),platform:'youtube',platform_video_id:'clip'+n,title:'切り抜き '+n,description,published_at:stamp(n),created_at:h.now,updated_at:h.now,...over});
 let y;
 const uploads=(n,descriptions)=>y.uploads.set(uu(n),descriptions.map((description,i)=>({videoId:'v'+n+'_'+i,description})));
 const seed=async({clips=true}={})=>{
  await h.reset();await seedNativeLedger(h);y=youtubeApi(f);
  await put('channel',[channel(1,'talent-one')]);
  await put('channel_platform_link',[{id:id(11),channel_id:id(1),platform:'youtube',platform_channel_id:uc(1),discovered_at:h.now},{id:id(12),channel_id:id(1),platform:'twitch',platform_channel_id:uc(9),discovered_at:h.now}]);
  await put('clip_channel',[clipChannel(100,uc(2)),clipChannel(101,uc(3),{review_status:'rejected'}),clipChannel(102,uc(8),{platform:'twitch',review_status:'pending'})]);
  if(clips)await put('clip_video',[
   clip(1,'英語版はこちら https://www.youtube.com/channel/'+uc(21)+'\n中文頻道 https://youtube.com/channel/'+uc(22)+'/videos'),
   clip(2,'roster https://www.youtube.com/channel/'+uc(1)+' known https://www.youtube.com/channel/'+uc(2)+' again https://www.youtube.com/channel/'+uc(21)),
   clip(3,'short id https://www.youtube.com/channel/UC123 lower https://www.youtube.com/channel/uc'+'0'.repeat(22)+' wrong host youtu.be/channel/'+uc(40)),
   // A failed attempt restarts one character later; a successful one resumes after the id.
   clip(4,'youtube.com/channel/youtube.com/channel/'+uc(23)+'youtube.com/channel/'+uc(24)+' tail youtube.com/channel/'+uc(25).slice(0,18)+'youtube.com/channel/'+uc(26)),
   clip(5,null),clip(6,'no links at all 日本語の説明'),
   clip(7,'undated https://www.youtube.com/channel/'+uc(27),{published_at:null}),
   clip(8,'twitch-known https://www.youtube.com/channel/'+uc(8)+' twitch-roster https://www.youtube.com/channel/'+uc(9),{status:'hidden'}),
  ]);
  // Search: 31 licensed, 32 unlicensed, 33 licensed through its channel description, 34 fails verification, 2/1 already known.
  y.search.set('ぶいすぽ 切り抜き',[{videoId:'s1',channelId:uc(31),channelTitle:'Licensed clipper'},{videoId:'s2',channelId:uc(32),channelTitle:'Unlicensed'},{videoId:'s3',channelId:uc(2),channelTitle:'Known'},{videoId:'s4',channelId:uc(31),channelTitle:'Licensed clipper again'}]);
  y.search.set('VSPO 切片',[{videoId:'s5',channelId:uc(33),channelTitle:'Channel-level licence'},{videoId:'s6',channelId:uc(1),channelTitle:'Roster'},{videoId:'s7',channelId:uc(21),channelTitle:'Also mined'}]);
  y.search.set('ぶいすぽっ！許諾番号',[{videoId:'s8',channelId:uc(34),channelTitle:'Verification fails'},{videoId:'s9',channelId:uc(31),channelTitle:'Licensed clipper'}]);
  y.search.set('manual query',Array.from({length:70},(_,n)=>({videoId:'m'+n,channelId:uc(60+n%3),channelTitle:'Manual '+n%3})));
  uploads(21,[LICENSED,LICENSED,LICENSED]);uploads(22,['no licence','nothing','here']);uploads(23,[LICENSED,LICENSED,LICENSED,'x']);uploads(24,[]);uploads(26,['a','b','c']);uploads(27,[LICENSED,LICENSED,LICENSED]);
  uploads(31,[LICENSED,LICENSED,'other',LICENSED]);uploads(32,['plain upload','another','third']);
  uploads(33,['元配信 https://www.youtube.com/watch?v=source00123','plain','plain']);y.channels.set(uc(33),{id:uc(33),title:'Channel-level licence',description:'ぶいすぽっ！許諾番号：99999',uploads:uu(33)});
  for(const n of [60,61,62])uploads(n,[LICENSED,LICENSED,LICENSED]);
  y.intercept=(u,path)=>path==='/playlistItems'&&u.searchParams.get('playlistId')===uu(34)?Response.json({error:{errors:[{reason:'backendError'}]}},{status:500}):null;
 };
 try{
  await t.test('full sweep: mined and searched candidates are verified and queued identically',async()=>{
   await seed();const out=await both();
   // Known: the roster's YouTube link, the approved clip channel and the Twitch-platform clip channel.
   // The roster's Twitch link and the rejected clip channel's id are not among the candidates.
   assert.deepEqual(complete(out),{unitsSpent:1500,distinctChannels:14,freshCandidates:11,alreadyKnown:3});
   assert.deepEqual(done(out),{queued:5,rejectedUnlicensed:6,unitsSpentSearch:1500});
   assert.deepEqual((await d1.prepare("SELECT platform_channel_id,discovered_via,license_number,display_name FROM public__clip_channel WHERE review_status='pending' AND platform='youtube' ORDER BY platform_channel_id").all()).results,[
    {platform_channel_id:uc(21),discovered_via:'description-link',license_number:'12712',display_name:'Also mined'}, // a later search hit supplies the title
    {platform_channel_id:uc(23),discovered_via:'description-link',license_number:'12712',display_name:null},
    {platform_channel_id:uc(27),discovered_via:'description-link',license_number:'12712',display_name:null},
    {platform_channel_id:uc(31),discovered_via:'search',license_number:'12712',display_name:'Licensed clipper'},
    {platform_channel_id:uc(33),discovered_via:'search',license_number:'99999',display_name:'Channel-level licence'},
   ]);
   // A provider failure during verification is a rejection, reported by the shared verifier.
   assert.ok(out.logs.some(line=>line[0]==='warn'&&line[1]==='clip-ingest: candidate verify failed'&&line[2].platformChannelId===uc(34)));
   t.diagnostic(JSON.stringify({case:'fullSweep',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,providerRequests:out.requests.length}));
  });
  await t.test('re-run: every candidate is now known, nothing is verified or written again',async()=>{
   await seed();await both();const again=await both();
   assert.deepEqual(complete(again),{unitsSpent:1500,distinctChannels:14,freshCandidates:6,alreadyKnown:8});
   assert.deepEqual(done(again),{queued:0,rejectedUnlicensed:6,unitsSpentSearch:1500});
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_channel').first()).n,8);
  });
  await t.test('dry run lists the same candidates and performs no verification or write',async()=>{
   await seed();const out=await both('--dry-run');
   assert.equal(out.logs.filter(line=>line[1]==='discover-clip-channels: candidate (dry-run)').length,11);
   assert.ok(out.requests.every(x=>x.startsWith('/search')));assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_channel').first()).n,3);
   assert.deepEqual(meters.queries.filter(sql=>/^insert/i.test(sql)&&/clip_channel/.test(sql)),[]);
  });
  await t.test('flags: --no-mine, --language, --query with --pages, and a --max-units ceiling',async()=>{
   await seed();const noMine=await both('--no-mine','--dry-run');assert.ok(!noMine.logs.some(line=>line[1]==='discover-clip-channels: mined descriptions'));assert.equal(meters.queries.filter(sql=>/RECURSIVE/.test(sql)).length,0);
   await seed();const language=await both('--language','zh');assert.equal(language.requests.filter(x=>x.startsWith('/search')).length,9);
   await seed();const manual=await both('--query','manual query','--pages','2','--no-mine');assert.equal(manual.requests.filter(x=>x.startsWith('/search')).length,2);assert.equal(done(manual).queued,3);
   await seed();const capped=await both('--max-units','250','--no-mine','--dry-run');assert.equal(capped.requests.length,2);
   assert.ok(capped.logs.some(line=>line[1]==='discover-clip-channels: unit budget reached, stopping sweep'));assert.ok(capped.logs.some(line=>line[1]==='discover-clip-channels: budget below plan, will stop early'));
  });
  await t.test('provider quota exhaustion stops the sweep and the verification identically',async()=>{
   await seed();let searches=0;y.intercept=(u,path)=>path==='/search'&&++searches===3?Response.json({error:{errors:[{reason:'quotaExceeded'}]}},{status:403}):null;
   const expected=await original('--no-mine');searches=0;const actual=await native('--no-mine');assert.deepEqual(actual,expected);
   assert.ok(actual.logs.some(line=>line[1]==='discover-clip-channels: quota exhausted, stopping'));assert.equal(actual.requests.filter(x=>x.startsWith('/search')).length,3);
   await seed();let pages=0;y.intercept=(u,path)=>path==='/playlistItems'&&++pages===2?Response.json({error:{errors:[{reason:'quotaExceeded'}]}},{status:403}):null;
   const expectedVerify=await original();pages=0;const actualVerify=await native();assert.deepEqual(actualVerify,expectedVerify);
   assert.ok(actualVerify.logs.some(line=>line[1]==='discover-clip-channels: quota exhausted during verify, stopping'));await same('clip_channel',{order:'platform_channel_id',omit:['id']});
  });
  await t.test('the native quota gate refuses to start and the search bucket denies before any request',async()=>{
   await seed();await d1.prepare('UPDATE public__youtube_admission_day SET ordinary=48500').run();f.state.sourceQuota={mode:'stop',unitsUsed:48500};
   const out=await both();assert.deepEqual(out.requests,[]);
   assert.deepEqual(out.logs,[['warn','discover-clip-channels: refusing to start, quota throttle engaged',{mode:'stop',unitsUsed:48500,limit:60000}]]);
   // Ninety-nine of the day's one hundred search attempts are already spent.
   await seed();await d1.prepare('UPDATE public__youtube_admission_day SET search=99').run();
   const denied=await native('--no-mine','--dry-run');assert.deepEqual(denied.requests.filter(x=>x.startsWith('/search')).length,1,'one admitted search, then denial without HTTP');
   assert.ok(denied.logs.some(line=>line[1]==='discover-clip-channels: quota exhausted, stopping'));assert.equal((await ledger(h)).search,100);
  });
  await t.test('an unacknowledged admission dispatches nothing; a failed queue insert stops the run',async()=>{
   await seed();hooks.mutate=(value,sql)=>sql==='batch'&&value.length===3?value.map(v=>({...v,success:false})):value;
   const out=await native('--no-mine','--dry-run');hooks.mutate=null;assert.deepEqual(out.requests,[],'no provider request without a committed admission');
   assert.equal(out.logs.filter(line=>line[0]==='error'&&line[1]==='discover-clip-channels: search failed').length,15);

   await seed();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__clip_channel WHEN NEW.platform_channel_id='"+uc(23)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   try{process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/fixture failure/);await quota.drain();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   const failed=drain();assert.equal(failed.requests.at(-1),'/playlistItems?playlistId='+uu(23)+'&part=snippet,contentDetails&maxResults=10','no provider request after the failed write');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__clip_channel WHERE platform_channel_id=?').bind(uc(23)).first()).n,0);assert.equal(f.pgCalls,0);

   await seed();let inserts=0;hooks.after=sql=>{if(sql==='batch'&&meters.queries.at(-1).startsWith('insert')&&++inserts===1)throw Error('lost acknowledgement');};
   process.argv=[...ARGV];quota=nativeAdmission(h);meter();await assert.rejects(r.run({signal:signal(),store:store()}),/lost acknowledgement/);await quota.drain();hooks.after=null;drain();
   assert.equal(meters.queries.filter(sql=>/^insert/i.test(sql)&&/clip_channel/.test(sql)).length,1,'an unknown outcome is never retried');
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__clip_channel WHERE review_status='pending' AND platform='youtube'").first()).n,1,'the write had committed');

   await seed();hooks.mutate=(value,sql)=>sql!=='batch'&&/RECURSIVE/.test(sql)?{...value,meta:{...value.meta,rows_written:1}}:value;
   process.argv=[...ARGV];quota=nativeAdmission(h);await assert.rejects(r.run({signal:signal(),store:store()}),/receipt/);hooks.mutate=null;assert.deepEqual(drain().requests,[],'an invalid read receipt stops before any provider request');
  });
  await t.test('only the 5,000 newest descriptions are mined, through the index, and none is returned',async()=>{
   await seed({clips:false});
   await put('clip_video',Array.from({length:5200},(_,n)=>clip(n,'clip '+n+' '+'説明'.repeat(60)+(n%500===0?' https://www.youtube.com/channel/'+uc(5000+n):''))));
   const texts=[];hooks.after=(sql,value)=>{for(const result of Array.isArray(value)?value:[value])for(const row of result?.results??[])if('description' in row)texts.push(row);};
   const out=await both('--no-mine');hooks.after=null;assert.equal(complete(out).distinctChannels,7);
   await seed({clips:false});await put('clip_video',Array.from({length:5200},(_,n)=>clip(n,'clip '+n+' '+'説明'.repeat(60)+(n%500===0?' https://www.youtube.com/channel/'+uc(5000+n):''))));
   const mined=await both('--dry-run');
   // Rows 0..4999 are the newest 5,000; the link in row 5000 is outside the scan.
   assert.deepEqual(mined.logs.find(line=>line[1]==='discover-clip-channels: mined descriptions')[2],{candidates:10,units:0});assert.deepEqual(texts,[]);
   const mine=meters.queries.findIndex(sql=>/RECURSIVE/.test(sql));assert.ok(mine>=0);
   t.diagnostic(JSON.stringify({case:'mine5200',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   // The scan's own 5,000-row limit plus the run's small ledger and lookup reads.
   assert.ok(meters.reads<5000+1000,'mining read '+meters.reads+' rows over a 5,200-row table');assert.ok(meters.bytes<60000,'returned '+meters.bytes+' bytes');
  });
  await t.test('every native query is served by an index',async()=>{
   await seed();const plans=[],seen=new Set();
   hooks.before=async(sql,batch)=>{for(const text of batch??[sql]){if(text==='batch'||seen.has(text)||/app_youtube_admission/.test(text))continue;seen.add(text);const numbered=[...text.matchAll(/\?(\d+)/g)].map(m=>Number(m[1])),params=Array(numbered.length?Math.max(...numbered):(text.match(/\?/g)??[]).length).fill('[]');plans.push('-- '+text.replace(/\s+/g,' ').slice(0,60),...await h.plan(text,...params));}};
   await native();hooks.before=null;
   assert.deepEqual(plans.filter(line=>/^SCAN (l|k|c|public__\w+)\b/.test(line)&&!/USING (COVERING )?INDEX/.test(line)),[],JSON.stringify(plans));
   assert.ok(plans.some(line=>line.includes('app_worker_clip_video_published')),JSON.stringify(plans));
   assert.ok(plans.some(line=>line.includes('public__channel_platform_link_unique'))&&plans.some(line=>line.includes('public__clip_channel_platform_id_unique')),JSON.stringify(plans));
   t.diagnostic(JSON.stringify({case:'queryPlans',plans}));
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();const expected=await original('--dry-run');
   process.argv=[...ARGV,'--dry-run'];sourceAdmission(h);meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);assert.equal(meters.calls,0,'the default path performs no D1 call');
   process.argv=[...ARGV];await assert.rejects(r.run({signal:signal(),store:{}}),/complete clip discovery store/);assert.deepEqual(drain().requests,[]);
  });
 }finally{await quota?.drain();process.argv=savedArgv;process.exitCode=savedExit;await h.dispose();}
});
