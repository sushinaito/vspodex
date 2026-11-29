// seed-music: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - candidates keep the source order, including PostgreSQL placing ended
//    streams without an end time FIRST under `ORDER BY actual_end_at DESC`;
//  - only ended, visible streams without a performance row qualify, and the
//    read walks the ended-stream index instead of the stream table;
//  - release time and duration keep the source's millisecond Dates;
//  - each insert/update is its own atomic batch: one failing row is reported
//    and skipped as in the source, an unknown outcome is never retried, and a
//    re-run inserts nothing;
//  - reclassification never overwrites a row an admin decided meanwhile;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHarness,assertFrozen,id,stampMs} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'seed-music':'4865d8972fac3d0a0d9e5d69374c54df325726872b56d86d93bf153cccc5ff65'});
const tables=['channel','stream','performance'];
const ARGV=['node','worker','seed-music'];
const NOW=Date.parse('2026-09-29T06:00:00.000Z');
const at=(minutes,micro='000000')=>stampMs(NOW-minutes*60000).replace(/\.\d{6}Z$/,'.'+micro+'Z');

test('seed-music native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode;
 const h=await createHarness({name:'worker-seed-music',tables,nowMs:NOW,extraSchema:workerCommandsSchemaStatements,entry:`
  export {createD1MusicSeedStore} from './apps/worker/src/lib/commands/d1-music-seed.ts';
  export {runSeedMusic as run} from './apps/worker/src/cli/seed-music.ts';
  export {runSeedMusic as original} from 'source:seed-music';`});
 const {r,f,d1,put,same,meter,meters,hooks,reset,source,drain}=h;
 const signal=()=>new AbortController().signal;
 let pageRows;
 const store=()=>r.createD1MusicSeedStore(h.binding,pageRows?{pageRows}:{});
 const original=async(...flags)=>{process.argv=[...ARGV,...flags];await source(()=>r.original({signal:signal()}));return drain();};
 const native=async(...flags)=>{process.argv=[...ARGV,...flags];f.pgCalls=0;await r.run({signal:signal(),store:store()});assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 const table=()=>same('performance',{order:'platform_video_id',omit:['id']});
 const both=async(...flags)=>{const expected=await original(...flags);meter();const actual=await native(...flags);assert.deepEqual(actual,expected);return {...actual,rows:await table()};};
 const complete=(out,name='seed-music: complete')=>out.logs.find(line=>line[1]===name)?.[2];

 const channel=(n,slug)=>({id:id(n),slug,display_name:slug,primary_platform:'youtube',review_status:'approved',created_at:at(99999),updated_at:at(99999)});
 const stream=(n,title,end,over={})=>({id:id(n),channel_id:id(1+n%2),platform:'youtube',platform_video_id:'music'+n,title,status:'ended',thumbnail_url:'https://i.ytimg.com/'+n,
  actual_start_at:end===null?null:at(end+95,'123456'),actual_end_at:end===null?null:at(end,'987654'),created_at:at(99000),updated_at:at(99000),...over});
 const perf=(n,title,over={})=>({id:id(n),primary_channel_id:id(1),platform:'youtube',platform_video_id:'perf'+n,performance_type:'cover_video',title_raw:title,review_status:'pending',is_active:true,is_archived_stream:true,classifier_score:0.9,classifier_reason:'cover-word',created_at:at(n),updated_at:at(n),...over});
 const seed=async()=>{
  await reset();await put('channel',[channel(1,'talent-one'),channel(2,'talent-two')]);
  await put('stream',[
   stream(101,'【歌ってみた】ライラック / 花芽すみれ',10),
   stream(102,'【Original MV】新曲',20,{platform:'twitch',platform_video_id:'twitch-102'}),
   stream(103,'Cover by talent-two',30,{thumbnail_url:null}),
   stream(104,'雑談配信',40),                                                   // not music
   stream(105,'【cover】end-less archive',null),                                 // PostgreSQL DESC: NULLs first
   stream(106,'【cover】start-less',50,{actual_start_at:null}),                  // no duration
   stream(107,'【cover】hidden',60,{is_hidden:true,hidden_reason:'upstream_gone'}),
   stream(108,'【cover】still live',70,{status:'live',actual_end_at:null}),
   stream(109,'【cover】already seeded',80),
   stream(110,'MV token only',90),
   // PostgreSQL leaves ties (and several end-less streams) in no particular order; the native read
   // pins id order. The fixture keeps every end time distinct so both sides are comparable.
   stream(111,'【cover】ended long ago',95),
  ]);
  await put('performance',[perf(900,'【cover】already seeded',{platform_video_id:'music109'})]);
 };
 try{
  await t.test('seeding: same candidates, order, verdicts and rows',async()=>{
   await seed();const out=await both();
   assert.deepEqual(complete(out),{scanned:8,classified:7,skipped:1,inserted:7,dryRun:false,reasons:{'cover-bracket':3,'cover-utatte-mita':1,'original-bracket':1,'cover-word':1,'mv-token':1}});
   const row=out.rows.find(p=>p.platform_video_id==='music101');
   assert.equal(row.released_at,at(105,'123000'),'release time keeps the millisecond Date');assert.equal(row.duration_seconds,5700);
   assert.equal(out.rows.find(p=>p.platform_video_id==='music106').duration_seconds,null);
   t.diagnostic(JSON.stringify({case:'seed',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
  });
  await t.test('re-run inserts nothing; dry run and --limit read the same rows',async()=>{
   await seed();await both();const again=await both();assert.deepEqual(complete(again),{scanned:1,classified:0,skipped:1,inserted:0,dryRun:false,reasons:{}});assert.equal(meters.writes,0);
   await seed();const dry=await both('--dry-run');assert.equal(complete(dry).inserted,0);assert.equal(meters.writes,0);
   await seed();const limited=await both('--limit','3');assert.equal(complete(limited).scanned,3);
   assert.deepEqual(limited.rows.map(p=>p.platform_video_id).sort(),['music101','music105','music109','twitch-102'],'the end-less stream first, then the newest ends (music109 was seeded before)');
   meter();for(const flags of [['--limit','0'],['--limit','x'],['--unknown']])await assert.rejects(native(...flags),/Invalid --limit|Unknown argument/);assert.equal(meters.calls,0);drain();
  });
  await t.test('paging: small native pages return the same candidates in the same order',async()=>{
   await seed();const expected=await original('--dry-run','--limit','9');pageRows=2;meter();const paged=await native('--dry-run','--limit','9');pageRows=undefined;
   assert.deepEqual(paged,expected);assert.ok(meters.calls>=5);
  });
  await t.test('reclassify: unchanged rows are kept, changed rows updated, negatives rejected',async()=>{
   await seed();await put('performance',[
    perf(901,'【cover】same',{classifier_score:1,classifier_reason:'cover-bracket'}),
    perf(902,'歌ってみた changed',{classifier_score:0.9,classifier_reason:'cover-word'}),
    perf(903,'just a chat stream'),
    perf(904,'【MV】type changes',{performance_type:'cover_video'}),
    perf(905,'【cover】approved already',{review_status:'approved'}),
   ]);
   const dry=await both('--reclassify','--dry-run');assert.equal(meters.writes,0);
   assert.deepEqual(complete(dry,'seed-music: reclassify complete'),{scanned:5,kept:1,changed:3,rejected:1,dryRun:true,reasons:{'cover-bracket':2,'cover-utatte-mita':1,'mv-bracket':1}});
   const out=await both('--reclassify');assert.equal(complete(out,'seed-music: reclassify complete').changed,3);
   const rejected=out.rows.find(p=>p.title_raw==='just a chat stream');assert.equal(rejected.review_status,'rejected');assert.equal(rejected.is_active,false);assert.equal(rejected.updated_at,h.now);
   const limited=await both('--reclassify','--limit','2');assert.equal(complete(limited,'seed-music: reclassify complete').scanned,2);
  });
  await t.test('reclassify leaves a row an admin decided after the read untouched',async()=>{
   await seed();await put('performance',[perf(903,'just a chat stream')]);let decided=false;
   hooks.before=async sql=>{if(sql==='batch'&&!decided){decided=true;await d1.prepare("UPDATE public__performance SET review_status='approved' WHERE id=?").bind(id(903)).run();}};
   await native('--reclassify');hooks.before=null;
   const row=await d1.prepare('SELECT review_status,is_active,classifier_reason FROM public__performance WHERE id=?').bind(id(903)).first();
   assert.deepEqual(row,{review_status:'approved',is_active:1,classifier_reason:'cover-word'});
  });
  await t.test('one failing insert is reported and skipped; a lost acknowledgement is not retried',async()=>{
   await seed();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__performance WHEN NEW.platform_video_id='music103' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   let out;try{meter();out=await native();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   assert.deepEqual(out.logs.filter(line=>line[0]==='error').map(line=>[line[1],line[3].platformVideoId]),[['seed-music: insert failed','music103']]);
   assert.equal(complete(out).inserted,6);assert.equal((await d1.prepare("SELECT count(*) n FROM public__performance WHERE platform_video_id='music103'").first()).n,0);
   await seed();let inserts=0;hooks.after=sql=>{if(sql==='batch'&&++inserts===2)throw Error('lost acknowledgement');};
   meter();const lost=await native();hooks.after=null;
   assert.equal(lost.logs.filter(line=>line[0]==='error'&&line[1]==='seed-music: insert failed').length,1);assert.equal(complete(lost).inserted,6);
   assert.equal(meters.queries.filter(sql=>/^insert/i.test(sql)).length,7,'one attempt per classified candidate');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__performance').first()).n,8,'the unacknowledged insert had committed');
   await seed();hooks.mutate=(value,sql)=>sql!=='batch'?{...value,success:false}:value;process.argv=[...ARGV];
   await assert.rejects(r.run({signal:signal(),store:store()}),/receipt/);hooks.mutate=null;drain();
  });
  await t.test('thousands of unrelated rows stay out of the read path',async()=>{
   await seed();
   await put('stream',Array.from({length:3000},(_,n)=>stream(10000+n,'【cover】old '+n,5000+n)));
   await put('performance',Array.from({length:3000},(_,n)=>perf(20000+n,'【cover】approved '+n,{review_status:'approved',platform_video_id:'old'+n,created_at:at(9000+n)})));
   const out=await both('--limit','12');assert.equal(complete(out).scanned,12);
   t.diagnostic(JSON.stringify({case:'seedAmong6000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   const reclassify=await both('--reclassify');assert.equal(complete(reclassify,'seed-music: reclassify complete').scanned,12);
   t.diagnostic(JSON.stringify({case:'reclassifyAmong6000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   meter();await native('--dry-run','--limit','12');assert.ok(meters.reads<200,'dry run read '+meters.reads+' rows beside 6,000 unrelated rows');
   meter();await native('--reclassify','--dry-run');assert.ok(meters.reads<100,'reclassify read '+meters.reads+' rows beside 3,000 approved performances');
   const plans=[];for(const sql of [...new Set(meters.queries)])plans.push(...await h.plan(sql,...Array(3).fill(null)).catch(()=>[]));
   meter();hooks.before=async sql=>{if(sql!=='batch')plans.push(...await h.plan(sql,...Array((sql.match(/\?(\d)/g)??[]).map(x=>+x.slice(1)).reduce((a,b)=>Math.max(a,b),0)).fill(null)));};
   await native('--dry-run','--limit','3');await native('--reclassify','--dry-run');hooks.before=null;
   t.diagnostic(JSON.stringify({case:'queryPlans',plans}));
   assert.deepEqual(plans.filter(line=>/^SCAN (s|p|public__\w+)\b/.test(line)&&!/USING (COVERING )?INDEX/.test(line)),[],JSON.stringify(plans));
   assert.ok(plans.some(line=>line.includes('public__stream_ended_recent_idx'))&&plans.some(line=>line.includes('public__performance_pending_idx')),JSON.stringify(plans));
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();const expected=await original();const rows=(await h.readBoth('performance',{order:'platform_video_id',omit:['id']})).source;
   await seed();process.argv=[...ARGV];meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);
   assert.deepEqual((await h.readBoth('performance',{order:'platform_video_id',omit:['id']})).source,rows);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await assert.rejects(r.run({signal:signal(),store:{}}),/complete music seed store/);drain();
  });
 }finally{process.argv=savedArgv;process.exitCode=savedExit;await h.dispose();}
});
