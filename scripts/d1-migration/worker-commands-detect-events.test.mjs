// detect-events: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - the source runs one title scan over the whole peer window per ungrouped
//    stream and tag; on D1 that is a table walk each time. The native command
//    must read the stream table once and answer peers from that snapshot;
//  - the snapshot replay must keep the source's paging effects: a stream that
//    an earlier candidate pulls into an event leaves later pages, and
//    `scanned` counts exactly what the source iterates;
//  - hosted D1 rejects LIKE/GLOB patterns above 50 bytes, so a long tag or a
//    long bracket key must not become a SQL pattern;
//  - an event, its members and its recomputed window commit together: a
//    failed write leaves no memberless event, and one failed row is reported
//    and skipped exactly as the source does, without a retry;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHarness,assertFrozen,id,stampMs} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'detect-events':'9af63e5be9bfe55717e5bd4f8267f25a4f943f8e8f11a11fd1e64a8ac41e0f73'});
const tables=['channel','stream','stream_classification','stream_collaborator','stream_event','stream_event_stream'];
const ARGV=['node','worker','detect-events'];
const NOW=Date.parse('2026-09-29T06:00:00.000Z');
/** Stream creation time `minutes` before the pinned clock, with microseconds. */
const at=(minutes,micro='000000')=>stampMs(NOW-minutes*60000).replace('000Z',micro.slice(3)+'Z').replace(/\.\d{3}/,'.'+micro.slice(0,3));

test('detect-events native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode;
 const h=await createHarness({name:'worker-detect-events',tables,nowMs:NOW,extraSchema:workerCommandsSchemaStatements,entry:`
  export {createD1EventBackfillStore} from './apps/worker/src/lib/commands/d1-event-backfill.ts';
  export {runDetectEvents as run} from './apps/worker/src/cli/detect-events.ts';
  export {runDetectEvents as original} from 'source:detect-events';
  export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';`});
 const {r,f,d1,pg,put,meter,meters,hooks,reset,source,drain}=h;
 const signal=()=>new AbortController().signal;
 let limits;
 const store=()=>r.createD1EventBackfillStore(h.binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,limits});
 const original=async(...flags)=>{
  process.argv=[...ARGV,...flags];
  await source(()=>r.original({signal:signal()}));
  // The synchronous PGlite scan can outlast workerd's idle connection.
  // Let Node process its close event before the next Miniflare request.
  await new Promise(setImmediate);
  return drain();
 };
 const native=async(...flags)=>{process.argv=[...ARGV,...flags];f.pgCalls=0;await r.run({signal:signal(),store:store()});assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 /** Events by slug and memberships by (slug, stream): ids are generated per store. */
 const state=async()=>{
  const stamp=c=>`to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c.split('.').pop()}`;
  const events=rows=>rows.map(row=>({...row,banner_hidden:!!row.banner_hidden})).sort((a,b)=>a.slug<b.slug?-1:1);
  const members=rows=>rows.sort((a,b)=>(a.slug+a.stream_id<b.slug+b.stream_id?-1:1));
  return {
   target:{events:events((await d1.prepare('SELECT slug,title,event_tag,detection_method,starts_at,ends_at,created_at,updated_at,banner_hidden FROM public__stream_event').all()).results),
    members:members((await d1.prepare('SELECT e.slug,m.stream_id,m.added_reason,m.added_at FROM public__stream_event_stream m JOIN public__stream_event e ON e.id=m.event_id').all()).results)},
   source:{events:events((await pg.query('SELECT slug,title,event_tag,detection_method,'+['starts_at','ends_at','created_at','updated_at'].map(stamp).join(',')+',banner_hidden FROM stream_event')).rows),
    members:members((await pg.query('SELECT e.slug,m.stream_id,m.added_reason,'+stamp('m.added_at')+' FROM stream_event_stream m JOIN stream_event e ON e.id=m.event_id')).rows)},
  };
 };
 const same=async()=>{const s=await state();assert.deepEqual(s.target,s.source);return s.target;};
 const both=async(...flags)=>{const expected=await original(...flags);meter();const actual=await native(...flags);assert.deepEqual(actual,expected);return {...actual,rows:await same()};};
 const done=out=>out.logs.find(line=>line[1]==='events: hashtag backfill done')?.[2];

 const channel=(n,slug,name,over={})=>({id:id(n),slug,display_name:name,primary_platform:'youtube',review_status:'approved',is_active:true,created_at:at(99999),updated_at:at(99999),...over});
 const stream=(n,host,title,minutes,over={})=>({id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title,status:'ended',created_at:at(minutes),updated_at:at(minutes),actual_start_at:at(minutes+60),actual_end_at:at(minutes),...over});
 const game=(n,name)=>({stream_id:id(n),stream_type:'gaming',game_canonical:name,confidence:0.9,model:'fixture',raw_json:{},classified_at:at(1)});
 const event=(n,slug,tag,method='hashtag',over={})=>({id:id(n),slug,title:tag??slug,event_tag:tag,detection_method:method,starts_at:at(5000),created_at:at(5000),updated_at:at(5000),...over});
 const member=(streamN,eventN,reason='fixture')=>({stream_id:id(streamN),event_id:id(eventN),added_reason:reason,added_at:at(5000)});
 const LONG='VSPOEN_SUPER_LONG_TOURNAMENT_NAME_FINALS';

 const seed=async({fillers=0,from=1000}={})=>{
  await reset();
  await put('channel',[
   channel(1,'talent-a','Talent A'),channel(2,'talent-b','Talent B'),channel(3,'talent-c','Talent C'),channel(4,'talent-d','Talent D'),
   channel(5,'talent-e','Talent E'),channel(6,'remia-aotsuki','Remia Aotsuki【VSPO! EN】',{aliases:['remia','レミア']}),channel(7,'talent-g','Talent G',{aliases:['しゃるる']}),
  ]);
  await put('stream_event',[
   event(901,'vsposhowdown-2026-09','VSPOShowdown'),event(902,'solobrand-2026-09','SoloBrand'),event(903,'event-charuru-2026-09','bkt:しゃるる杯','bracket',{title:'しゃるる杯'}),
   event(904,'ぶいすぽ甲子園2026-taken','OtherTag'),event(905,'collab-existing','bkt:solo','bracket'),
  ]);
  await put('stream',[
   // 1. New hashtag event: A, B, C plus a HIDDEN stream of D (the hashtag peer scan has no is_hidden filter).
   stream(101,1,'【APEX】#ぶいすぽ甲子園2026 本戦',100),stream(102,2,'＃ぶいすぽ甲子園2026 本戦 B視点',110,{status:'live',actual_end_at:null}),
   stream(103,3,'#ぶいすぽ甲子園2026',120),stream(104,4,'#ぶいすぽ甲子園2026 (hidden)',130,{is_hidden:true,hidden_reason:'upstream_gone'}),
   stream(105,1,'#ぶいすぽ甲子園2026x is a different tag',140),
   // 2. Existing hashtag event: C joins; E's self-dominated brand tag is skipped.
   stream(111,1,'#VSPOShowdown day1',4000),stream(112,2,'#VSPOShowdown day1',4001),stream(113,3,'late #VSPOShowdown pov',200),
   stream(121,5,'#SoloBrand 1',4002),stream(122,5,'#SoloBrand 2',4003),stream(123,5,'#SoloBrand 3',4004),stream(124,5,'#SoloBrand 4 #apex #雑談',210),
   // 3. Host self-brand: Remia's own tag never groups from her side; a guest stream creates the event and pulls hers in.
   stream(131,6,'#RemiaAotsuki debut',300),stream(132,6,'#RemiaAotsuki second',310),stream(133,2,'celebrating #RemiaAotsuki',320),
   // 4. Bracket event: key "vcr" once the classified game is stripped; an unclassified stream keys to "vcrrust".
   stream(141,1,'【VCR RUST】初日',400),stream(142,2,'【VCR RUST】 day1',410),stream(143,3,'【V.C.R Rust】最終日',420),stream(144,4,'【VCR RUST】unclassified',430),
   stream(145,5,'「VCR RUST」hidden',440,{is_hidden:true,hidden_reason:'upstream_gone'}),
   // 5. Existing bracket event; two-channel bracket that stays ungrouped; generic/org brackets.
   stream(151,1,'【しゃるる杯】決勝',500),stream(152,7,'【しゃるる杯】主催',505),stream(153,1,'【ふたりだけ杯】',510),stream(154,2,'【ふたりだけ杯】',511),
   stream(155,3,'【大会】【ぶいすぽっ！】【APEX】',520),
   // 6. Long tag: over D1's 50-byte pattern limit as a case-class GLOB, and it contains LIKE's "_" wildcard.
   stream(161,1,'#'+LONG+' day1',600),stream(162,2,'watch #'+LONG,610),stream(163,3,'#'+LONG.replaceAll('_','x')+' is not the tag',620),
   // 7. Already grouped elsewhere: a peer by tag, but it keeps its event.
   stream(171,4,'#ぶいすぽ甲子園2026 rerun',150),
   // 8. Outside the five-year peer window, still a candidate itself.
   stream(181,4,'#ぶいすぽ甲子園2026 ancient',6*365*24*60),
   // 9. Scheduled stream without an actual start: the event window falls back through the anchor.
   stream(191,5,'#ぶいすぽ甲子園2026 予定',90,{status:'scheduled',actual_start_at:null,actual_end_at:null,scheduled_start_at:at(-120)}),
  ]);
  await put('stream_classification',[game(141,'Rust'),game(142,'Rust'),game(143,'Rust'),game(145,'Rust'),game(101,'Apex Legends')]);
  await put('stream_event_stream',[member(111,901),member(112,901),member(121,902),member(122,902),member(123,902),member(152,903),member(171,904)]);
  // Fillers share created_at in blocks, so page boundaries fall inside ties.
  if(fillers)await put('stream',Array.from({length:fillers},(_,n)=>stream(10000+n,1+n%5,'ふつうの配信 '+n,from+Math.floor(n/40),{actual_start_at:at(7000),actual_end_at:at(6900)})));
 };
 try{
  await t.test('hashtag and bracket backfill: same events, members, windows and operator output',async()=>{
   await seed();const out=await both();
   assert.deepEqual(done(out),{scanned:22,created:4,joined:3});
   const slugs=out.rows.events.map(e=>e.slug);
   assert.ok(slugs.includes('remiaaotsuki-2026-09')&&slugs.includes('vsposhowdown-2026-09')&&slugs.some(s=>s.startsWith('vspoen-super-long')));
   const members=slug=>out.rows.members.filter(m=>m.slug===slug).map(m=>Number(m.stream_id.slice(-4)));
   const koshien=out.rows.events.find(e=>e.event_tag==='ぶいすぽ甲子園2026');
   assert.deepEqual(members(koshien.slug),[101,102,103,104,181,191],'three channels, the hidden peer and the scheduled stream; 171 keeps its own event; 181 is outside the peer window but joins on its own turn');
   assert.equal(koshien.ends_at,null,'a live member keeps the event open');
   assert.deepEqual(members('vsposhowdown-2026-09'),[111,112,113]);assert.deepEqual(members('solobrand-2026-09'),[121,122,123],'a fourth self-tagged stream would exceed the host ceiling');
   assert.deepEqual(members('remiaaotsuki-2026-09'),[131,132,133]);
   const vcr=out.rows.events.find(e=>e.event_tag==='bkt:vcr');assert.equal(vcr.title,'VCR RUST');assert.equal(vcr.detection_method,'bracket');assert.deepEqual(members(vcr.slug),[141,142,143]);
   assert.deepEqual(members('event-charuru-2026-09'),[151,152]);
   assert.ok(out.logs.some(line=>line[0]==='debug'&&line[1]==='group: skipping host-dominated hashtag attach'&&line[2].tag==='SoloBrand'));
   t.diagnostic(JSON.stringify({case:'backfill',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
  });
  await t.test('re-run: nothing new is created or joined, and nothing is written',async()=>{
   await seed();await both();const again=await both();
   assert.deepEqual(done(again),{scanned:7,created:0,joined:0});assert.equal(meters.writes,0,'an idempotent re-run performs no write');
  });
  await t.test('--hashtag-only is the default; --overlap-only runs the shared collab-overlap sweep',async()=>{
   await seed();const alias=await both('--hashtag-only');assert.deepEqual(done(alias),{scanned:22,created:4,joined:3});
   await reset();await put('channel',[channel(1,'talent-a','Talent A'),channel(2,'talent-b','Talent B'),channel(3,'talent-c','Talent C')]);
   await put('stream',[stream(201,1,'コラボ',10,{status:'live',actual_end_at:null}),stream(202,2,'コラボ',11,{status:'live',actual_end_at:null}),stream(203,3,'ソロ',12,{status:'live',actual_end_at:null})]);
   const collab=(n,streamN,matched)=>({id:id(n),stream_id:id(streamN),raw_name:'Talent '+matched,matched_channel_id:id(matched),confidence:1,review_status:'approved',source:'llm',created_at:at(5)});
   await put('stream_collaborator',[collab(301,201,2),collab(302,202,1)]);
   // The shared native sweep (already used by the daemon) returns the total only: its PostgreSQL twin
   // also logs a 'sweep done' breakdown line, which the native command therefore does not print.
   const expected=await original('--overlap-only');meter();const out=await native('--overlap-only');out.rows=await same();
   assert.deepEqual(expected.logs.map(line=>line[1]),['events: starting collab-overlap sweep','events: collab-overlap sweep done','events: collab-overlap sweep complete']);
   assert.deepEqual(out.logs,expected.logs.filter(line=>line[1]!=='events: collab-overlap sweep done'));
   assert.deepEqual(out.logs,[['info','events: starting collab-overlap sweep'],['info','events: collab-overlap sweep complete',{grouped:2}]]);
   assert.equal(out.rows.events.length,1);assert.equal(out.rows.events[0].detection_method,'collab_overlap');assert.equal(out.rows.members.length,2);
  });
  await t.test('paging: ties at page boundaries and peers pulled out of later pages are replayed exactly',async()=>{
   // 330 untagged streams sit between stream 101 and stream 102 in creation order, forty to a timestamp.
   // Page one is 191, 101 and 98 fillers; 191 creates the event and takes 102 and 103 with it, so they are
   // gone from their later page. 101 was already fetched with 191 and is still iterated.
   await seed({fillers:330,from:101});const out=await both();
   assert.deepEqual(done(out),{scanned:22+330-2,created:4,joined:3});
   limits={pageRows:7,pageBytes:4096};meter();await seed({fillers:330,from:101});const expected=await original();const paged=await native();limits=undefined;
   assert.deepEqual(paged,expected,'small snapshot pages give the same replay');await same();assert.ok(meters.calls>50);
  });
  await t.test('a slug already taken gets the next suffix; equal start months share a base',async()=>{
   // A three-letter key is too short for a readable slug, so the base is the hashed form.
   await seed();await put('stream_event',[event(910,'event-922c0484-2026-09',null,'collab_overlap'),event(911,'event-922c0484-2026-09-2',null,'collab_overlap'),event(912,'remiaaotsuki-2026-09',null,'collab_overlap')]);
   const out=await both();assert.equal(out.rows.events.find(e=>e.event_tag==='bkt:vcr').slug,'event-922c0484-2026-09-3');assert.equal(out.rows.events.find(e=>e.event_tag==='RemiaAotsuki').slug,'remiaaotsuki-2026-09-2');
  });
  await t.test('one snapshot: reads do not grow with the number of tagged streams, and no pattern reaches SQL',async()=>{
   await seed({fillers:3000});
   const patterns=[];hooks.before=(sql,batch)=>{for(const text of batch??[sql])if(/\b(GLOB|LIKE)\b/.test(text))patterns.push(text);};
   const out=await both();hooks.before=null;
   assert.deepEqual(patterns,[],'no LIKE/GLOB statement, so no 50-byte pattern limit');
   const streams=3000+31;
   t.diagnostic(JSON.stringify({case:'backfillAmong3000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,scanned:done(out).scanned}));
   // One pass: the (created_at,id) index entry, the row, the two key probes and the page buffer per stream;
   // then a few indexed reads per tagged target. A title scan per target would be 20+ passes over these rows.
   assert.ok(meters.reads<6*streams,'backfill read '+meters.reads+' rows over '+streams+' streams');
   assert.ok(meters.calls<60,'backfill made '+meters.calls+' calls');
  });
  await t.test('every native query is served by an index',async()=>{
   await seed();const plans=[],seen=new Set();
   hooks.before=async(sql,batch)=>{for(const text of batch??[sql]){if(text==='batch'||seen.has(text))continue;seen.add(text);const numbered=[...text.matchAll(/\?(\d+)/g)].map(m=>Number(m[1]));plans.push('-- '+text.replace(/\s+/g,' ').slice(0,60),...await h.plan(text,...Array(Math.max(...numbered)).fill('[]')));}};
   limits={pageRows:20};await native();limits=undefined;hooks.before=null;
   t.diagnostic(JSON.stringify({case:'queryPlans',plans}));
   assert.deepEqual(plans.filter(line=>/^SCAN (s|m|e|c|k|public__\w+)\b/.test(line)&&!/USING (COVERING )?INDEX/.test(line)),[],JSON.stringify(plans));
   assert.ok(plans.some(line=>/SEARCH s USING INDEX public__stream_created_at_id_idx \(\(created_at,id\)<\(\?,\?\)\)/.test(line)),'the page cursor is an index range: '+JSON.stringify(plans));
   assert.ok(plans.some(line=>line.includes('public__stream_event_event_tag_unique')),JSON.stringify(plans));
  });
  await t.test('a failed row leaves no memberless event, is reported like the source and is not retried',async()=>{
   await seed();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE INSERT ON public__stream_event_stream WHEN NEW.stream_id='"+id(103)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   let out;try{meter();out=await native();}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   // The 191 target's create batch includes peer 103 and fails as a whole; so do 101's and 102's. 103's own row fails too.
   const failed=out.logs.filter(line=>line[0]==='error'&&line[1]==='events: hashtag-backfill row failed').map(line=>Number(line[3].streamId.slice(-4)));
   assert.deepEqual(failed,[191,101,102,103,181],'every target whose batch would add 103, and 103 itself');
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__stream_event WHERE event_tag='ぶいすぽ甲子園2026'").first()).n,0,'the event insert rolled back with its members');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_event e WHERE NOT EXISTS(SELECT 1 FROM public__stream_event_stream m WHERE m.event_id=e.id)').first()).n,1,'only the seeded memberless event');
   // 181 would have joined the event 191 creates; with that event gone it tries (and fails) to create it.
   assert.deepEqual(done(out),{scanned:22,created:3,joined:2});
   assert.equal(meters.queries.filter(sql=>/^INSERT INTO public__stream_event\(/.test(sql)).length,3+failed.length,'one attempt per row, no retry');
  });
  await t.test('a lost acknowledgement is reported for that row only; an invalid snapshot receipt stops before any write',async()=>{
   await seed();let creates=0;hooks.after=sql=>{if(sql==='batch'&&/^INSERT INTO public__stream_event\(/.test(meters.queries.at(-3))&&++creates===1)throw Error('lost acknowledgement');};
   meter();const out=await native();hooks.after=null;
   assert.equal(out.logs.filter(line=>line[0]==='error'&&line[1]==='events: hashtag-backfill row failed').length,1);
   // The batch had committed: the event exists once, later rows see it, and nothing is created twice.
   assert.equal((await d1.prepare("SELECT count(*) n FROM public__stream_event WHERE event_tag='ぶいすぽ甲子園2026'").first()).n,1);
   assert.deepEqual(done(out),{scanned:22,created:3,joined:3});
   await seed();hooks.mutate=(value,sql)=>sql!=='batch'&&/public__stream_created_at_id_idx/.test(sql)?{...value,meta:{...value.meta,rows_written:1}}:value;
   process.argv=[...ARGV];meter();await assert.rejects(r.run({signal:signal(),store:store()}),/receipt/);hooks.mutate=null;drain();assert.equal(meters.calls,1);assert.equal(meters.writes,0);
  });
  await t.test('an aborted signal stops between rows with the same summary',async()=>{
   await seed();const expected=await (async()=>{process.argv=[...ARGV];const ctrl=new AbortController();const proxied=f.pg;
    f.pg=new Proxy(proxied,{get(o,k,receiver){if(k==='insert')return(...a)=>{ctrl.abort();return o.insert(...a);};return Reflect.get(o,k,receiver);}});
    try{await source(()=>r.original({signal:ctrl.signal}));}finally{f.pg=proxied;}return drain();})();
   const ctrl=new AbortController();hooks.after=sql=>{if(sql==='batch')ctrl.abort();};process.argv=[...ARGV];f.pgCalls=0;
   await r.run({signal:ctrl.signal,store:store()});hooks.after=null;assert.deepEqual(drain(),expected);assert.equal(f.pgCalls,0);
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();const expected=await original();const rows=(await state()).source;
   await seed();process.argv=[...ARGV];meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);assert.deepEqual((await state()).source,rows);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await assert.rejects(r.run({signal:signal(),store:{}}),/complete event backfill store/);
   assert.throws(()=>r.createD1EventBackfillStore(h.binding,{textProfile:'other'}),/configuration/);
  });
 }finally{process.argv=savedArgv;process.exitCode=savedExit;await h.dispose();}
});
