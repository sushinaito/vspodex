// cleanup-phantom-collabs: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - the reverse-mention lane must never load a mentioner channel's history:
//    only streams inside an audit row's +-6h window may be read or returned
//    (the 67 MB/run incident), and every response stays byte-bounded;
//  - the regex lane may read descriptions only for the candidate's own stream,
//    once per stream, and only when the stored name occurs in that text at all;
//  - a DELETE can reach only the lane the audit read (admin-curated, rejected
//    and LLM rows survive), a failed statement removes nothing, and a lost or
//    malformed acknowledgement stops the command without a second attempt;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHarness,assertFrozen,id} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'cleanup-phantom-collabs':'b6392d36d2e832b0a870e65b69c87cad5b9987c766fd185c32cecc0578f2dde0'});
const tables=['channel','channel_platform_link','external_streamer','stream','stream_collaborator'];
const at=(day,time='00:00:00.000000')=>'2026-09-'+String(day).padStart(2,'0')+'T'+time+'Z';
const ARGV=['node','worker','cleanup-phantom-collabs'];

test('cleanup-phantom-collabs native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode;
 const h=await createHarness({name:'worker-cleanup',tables,extraSchema:workerCommandsSchemaStatements,entry:`
  export {createD1PhantomCleanupStore} from './apps/worker/src/lib/commands/d1-phantom-cleanup.ts';
  export {runCleanupPhantomCollabsCli as run} from './apps/worker/src/cli/cleanup-phantom-collabs.ts';
  export {runCleanupPhantomCollabsCli as original} from 'source:cleanup-phantom-collabs';
  export {POSTGRES_TEXT_PROFILE} from './packages/db/src/d1/postgres-text-profile.ts';`});
 const {r,f,d1,put,same,meter,meters,hooks,reset,source,drain}=h;
 const signal=()=>new AbortController().signal;
 let limits;
 const store=()=>r.createD1PhantomCleanupStore(h.binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,limits});
 const original=async(...flags)=>{process.argv=[...ARGV,...flags];await source(()=>r.original({signal:signal()}));return drain();};
 const native=async(...flags)=>{process.argv=[...ARGV,...flags];f.pgCalls=0;await r.run({signal:signal(),store:store()});assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 /** Same flags on both sides from the same seeded state: identical operator output and rows. */
 const both=async(...flags)=>{const expected=await original(...flags);meter();const actual=await native(...flags);assert.deepEqual(actual,expected);await same('stream_collaborator');return actual;};
 const summary=(out,key)=>JSON.parse(out.console.at(-1)[0])[key];

 const channel=(n,slug,name,over={})=>({id:id(n),slug,display_name:name,primary_platform:'youtube',review_status:'approved',is_active:true,created_at:at(1),updated_at:at(1),...over});
 const stream=(n,host,over={})=>({id:id(n),channel_id:id(host),platform:'youtube',platform_video_id:'video'+n,title:'配信 '+n,description:null,status:'ended',created_at:at(2),updated_at:at(2),...over});
 const external=(n,name)=>({id:id(n),raw_name:name,platform:'youtube',platform_handle:name.toLowerCase(),review_status:'pending',created_at:at(1),updated_at:at(1)});
 let ordinal=0;
 const collab=(n,streamN,name,over={})=>({id:id(n),stream_id:id(streamN),raw_name:name,matched_channel_id:null,external_streamer_id:null,match_score:null,confidence:1,review_status:'pending',source:null,created_at:at(3,'00:'+String(Math.floor(++ordinal/60)).padStart(2,'0')+':'+String(ordinal%60).padStart(2,'0')+'.000001'),...over});

 // ---------------------------------------------------------------- regex lane
 const seedRegex=async()=>{
  await reset();ordinal=0;
  await put('channel',[channel(1,'shinomiya-runa','紫宮るな'),channel(2,'aizawa-ema','Aizawa Ema')]);
  await put('stream',[
   stream(101,1,{title:'コラボ配信',description:'今日のコラボ相手\nhttps://www.youtube.com/@kkb_yumi\n\n🌙使用させていただいてる素材\nBGM https://www.youtube.com/channel/UCir67pOSMAaswHt5dj47KDA'}),
   stream(102,2,{title:'Solo stream',description:'archive: https://www.youtube.com/@AizawaEma_sub\n\nwith\n@TokoyamiTowa'}),
   stream(103,1,{title:'雑談 with @Guest_01',description:null}),
   stream(104,1,{title:'歌枠',description:'mix：@Mixer_san 様\nMovie：@movie_maker'}),
  ]);
  const names=['kkb_yumi','UCir67pOSMAaswHt5dj47KDA','AizawaEma_sub','TokoyamiTowa','Guest_01','ghost_name','KKB_Yumi','Mixer_san','movie_maker','llm_handle','ab','x'.repeat(31),'日本語の名前','legacy_gone','legacy_scored','repointed'];
  await put('external_streamer',names.map((name,i)=>external(200+i,name==='KKB_Yumi'?'kkb_yumi_alt':name)));
  const ext=name=>({external_streamer_id:id(200+names.indexOf(name))});
  await put('stream_collaborator',[
   collab(301,101,'kkb_yumi',{...ext('kkb_yumi'),source:'regex',review_status:'approved'}),            // genuine URL mention
   collab(302,101,'UCir67pOSMAaswHt5dj47KDA',{...ext('UCir67pOSMAaswHt5dj47KDA'),source:'regex'}),     // BGM credit block
   collab(303,102,'AizawaEma_sub',{...ext('AizawaEma_sub'),source:'regex',review_status:'rejected'}),   // host sub-account
   collab(304,102,'TokoyamiTowa',{...ext('TokoyamiTowa'),source:'regex'}),                              // bare handle
   collab(305,103,'Guest_01',{...ext('Guest_01')}),                                                     // legacy arm, title-only text
   collab(306,103,'ghost_name',{...ext('ghost_name'),source:'regex',review_status:'approved'}),        // text never names it
   collab(307,101,'KKB_Yumi',{...ext('KKB_Yumi'),source:'regex'}),                                      // case-insensitive name
   collab(308,104,'Mixer_san',{...ext('Mixer_san'),source:'regex'}),                                    // production credit
   collab(309,104,'movie_maker',{...ext('movie_maker')}),                                               // legacy arm, production credit
   // Outside the lane: none of these may be audited or deleted.
   collab(310,103,'llm_handle',{...ext('llm_handle'),source:'llm'}),
   collab(311,103,'ab',{...ext('ab'),source:'regex'}),
   collab(312,103,'x'.repeat(31),{...ext('x'.repeat(31)),source:'regex'}),
   collab(313,103,'日本語の名前',{...ext('日本語の名前'),source:'regex'}),
   collab(314,103,'legacy_gone',{...ext('legacy_gone'),confidence:0.9}),
   collab(315,103,'legacy_scored',{...ext('legacy_scored'),match_score:0.8}),
   collab(316,103,'repointed',{source:'regex',matched_channel_id:id(2),review_status:'approved'}),
  ]);
 };
 try{
  await t.test('regex lane: dry run reports the same phantoms and writes nothing',async()=>{
   await seedRegex();const out=await both('--dry-run');
   assert.deepEqual(summary(out,'cleanup_phantom_collabs_summary'),{total_audited:9,phantoms_found:5,deleted:0,dry_run:true,by_review_status:{pending:3,approved:1,rejected:1}});
   assert.equal(meters.writes,0);
  });
  await t.test('regex lane: deletes exactly the source phantoms, then a re-run is a no-op',async()=>{
   await seedRegex();const out=await both();
   assert.equal(summary(out,'cleanup_phantom_collabs_summary').deleted,5);
   assert.deepEqual((await d1.prepare('SELECT id FROM public__stream_collaborator ORDER BY id').all()).results.map(row=>row.id),[301,304,305,307,310,311,312,313,314,315,316].map(id));
   const again=await both();assert.deepEqual(summary(again,'cleanup_phantom_collabs_summary'),{total_audited:4,phantoms_found:0,deleted:0,dry_run:false,by_review_status:{pending:0,approved:0,rejected:0}});
   assert.equal(meters.writes,0,'an idempotent re-run performs no write');
  });
  await t.test('regex lane: --limit audits the same oldest rows and invalid flags fail before any query',async()=>{
   await seedRegex();const out=await both('--limit','3');
   assert.deepEqual(summary(out,'cleanup_phantom_collabs_summary'),{total_audited:3,phantoms_found:2,deleted:2,dry_run:false,by_review_status:{pending:1,approved:0,rejected:1}});
   meter();for(const flags of [['--limit','0'],['--limit','x'],['--unknown']]){process.argv=[...ARGV,...flags];await assert.rejects(r.run({signal:signal(),store:store()}),/Invalid --limit|Unknown argument/);}
   assert.equal(meters.calls,0);assert.equal(f.pgCalls,0);
  });
  await t.test('regex lane: descriptions cross the boundary once per stream and only when the name occurs',async()=>{
   await seedRegex();const texts=[];
   hooks.after=(sql,value)=>{for(const result of Array.isArray(value)?value:[value])for(const row of result.results??[])if('description' in row)texts.push(row.id);};
   await native('--dry-run');
   // 103 is needed for Guest_01 only; ghost_name is decided in SQL. 101/102/104 are each read once.
   assert.deepEqual(texts.sort(),[101,102,103,104].map(id));
   await reset();ordinal=0;await put('channel',[channel(1,'shinomiya-runa','紫宮るな')]);await put('stream',[stream(101,1,{description:'nothing relevant here'})]);await put('external_streamer',[external(200,'ghost_name')]);
   await put('stream_collaborator',[collab(301,101,'ghost_name',{external_streamer_id:id(200),source:'regex'})]);texts.length=0;
   hooks.after=(sql,value)=>{for(const result of Array.isArray(value)?value:[value])for(const row of result.results??[])if('description' in row)texts.push(row.id);};
   const out=await native('--dry-run');assert.equal(summary(out,'cleanup_phantom_collabs_summary').phantoms_found,1);assert.deepEqual(texts,[],'an absent name is a phantom without loading any text');
  });
  await t.test('regex lane: thousands of unrelated rows stay out of the read path',async()=>{
   await seedRegex();
   await put('stream',Array.from({length:1500},(_,n)=>stream(10000+n,1+n%2,{title:'unrelated '+n,description:'x'.repeat(400)+' @someone_'+n})));
   await put('external_streamer',Array.from({length:60},(_,n)=>external(20000+n,'busy_name_'+n)));
   await put('stream_collaborator',Array.from({length:3000},(_,n)=>collab(30000+n,10000+n%1500,'llm person '+n,{source:'llm',confidence:0.7,match_score:0.6,matched_channel_id:id(1+n%2),review_status:'approved'})));
   await put('stream_collaborator',Array.from({length:60},(_,n)=>collab(40000+n,10000+n,'busy_name_'+n,{source:'regex',external_streamer_id:id(20000+n)})));
   const out=await both();
   assert.equal(summary(out,'cleanup_phantom_collabs_summary').total_audited,69);
   t.diagnostic(JSON.stringify({case:'regexLaneLarge',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   assert.ok(meters.reads<1500,'regex lane read '+meters.reads+' rows on a fixture with 4,500 unrelated rows');
   assert.ok(meters.bytes<200000,'regex lane returned '+meters.bytes+' bytes');
  });
  await t.test('regex lane: large descriptions are returned in bounded pages with the same verdicts',async()=>{
   await reset();ordinal=0;await put('channel',[channel(1,'shinomiya-runa','紫宮るな')]);
   await put('stream',Array.from({length:700},(_,n)=>stream(1000+n,1,{description:'あ'.repeat(3000)+'\n'+(n%2?'BGM ':'collab ')+'https://www.youtube.com/@big_name_'+n})));
   await put('external_streamer',Array.from({length:700},(_,n)=>external(5000+n,'big_name_'+n)));
   await put('stream_collaborator',Array.from({length:700},(_,n)=>collab(8000+n,1000+n,'big_name_'+n,{source:'regex',external_streamer_id:id(5000+n)})));
   let largest=0;hooks.after=(sql,value)=>{for(const result of Array.isArray(value)?value:[value])largest=Math.max(largest,Buffer.byteLength(JSON.stringify(result.results??[])));};
   const out=await both('--dry-run');assert.equal(summary(out,'cleanup_phantom_collabs_summary').phantoms_found,350);
   assert.ok(largest<=3*1024*1024+1024,'one response carried '+largest+' bytes');
   t.diagnostic(JSON.stringify({case:'regexLaneLargeText',calls:meters.calls,rows_read:meters.reads,bytes:meters.bytes,largestResponse:largest}));
  });
  await t.test('regex lane: failed delete rolls back; lost or malformed acknowledgements stop without a retry',async()=>{
   await seedRegex();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE DELETE ON public__stream_collaborator WHEN OLD.id='"+id(308)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   try{process.argv=[...ARGV];meter();await assert.rejects(r.run({signal:signal(),store:store()}));}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,16,'a failed statement removes nothing');
   assert.equal(meters.queries.filter(sql=>/^DELETE/.test(sql)).length,1);assert.equal(f.pgCalls,0);

   await seedRegex();drain();meter();hooks.after=sql=>{if(sql==='batch')throw Error('lost acknowledgement');};
   await assert.rejects(r.run({signal:signal(),store:store()}),/lost acknowledgement/);hooks.after=null;
   assert.equal(meters.queries.filter(sql=>/^DELETE/.test(sql)).length,1,'an unknown outcome is never retried');
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,11,'the write had committed');

   await seedRegex();drain();meter();hooks.mutate=(value,sql)=>sql==='batch'?value.map(v=>({...v,success:false})):value;
   await assert.rejects(r.run({signal:signal(),store:store()}),/acknowledgement|receipt/i);hooks.mutate=null;
   assert.equal(meters.queries.filter(sql=>/^DELETE/.test(sql)).length,1);

   await seedRegex();drain();meter();hooks.mutate=(value,sql)=>sql==='batch'?value:{...value,meta:{...value.meta,rows_read:undefined}};
   await assert.rejects(r.run({signal:signal(),store:store()}),/acknowledgement|receipt/i);hooks.mutate=null;
   assert.equal(meters.calls,1,'an invalid read receipt stops before any further query');assert.equal(meters.writes,0);assert.equal(f.pgCalls,0);
  });
  await t.test('regex lane: a row that left the lane after the audit read is not deleted',async()=>{
   await seedRegex();let moved=false;
   hooks.before=async sql=>{if(sql==='batch'&&!moved){moved=true;await d1.prepare("UPDATE public__stream_collaborator SET external_streamer_id=NULL,matched_channel_id=?,review_status='approved' WHERE id=?").bind(id(2),id(302)).run();}};
   const out=await native();hooks.before=null;
   assert.equal(summary(out,'cleanup_phantom_collabs_summary').phantoms_found,5);assert.equal(summary(out,'cleanup_phantom_collabs_summary').deleted,4);
   assert.equal((await d1.prepare('SELECT matched_channel_id FROM public__stream_collaborator WHERE id=?').bind(id(302)).first()).matched_channel_id,id(2));
  });
  await t.test('regex lane: aborting between batches stops with the source warning',async()=>{
   await reset();ordinal=0;await put('channel',[channel(1,'shinomiya-runa','紫宮るな')]);await put('stream',[stream(101,1,{description:'nothing'})]);
   await put('external_streamer',Array.from({length:501},(_,n)=>external(5000+n,'gone_'+n)));
   await put('stream_collaborator',Array.from({length:501},(_,n)=>collab(8000+n,101,'gone_'+n,{source:'regex',external_streamer_id:id(5000+n)})));
   const expected=await (async()=>{process.argv=[...ARGV];const ctrl=new AbortController();const proxied=f.pg;let deletes=0;
    f.pg=new Proxy(proxied,{get(o,k,receiver){if(k==='execute')return async query=>{const rows=await o.execute(query);if(/DELETE FROM/.test(JSON.stringify(query.queryChunks?.[0]?.value??''))&&++deletes===1)ctrl.abort();return rows;};return Reflect.get(o,k,receiver);}});
    try{await source(()=>r.original({signal:ctrl.signal}));}finally{f.pg=proxied;}return drain();})();
   const ctrl=new AbortController();hooks.after=sql=>{if(sql==='batch')ctrl.abort();};process.argv=[...ARGV];f.pgCalls=0;
   await r.run({signal:ctrl.signal,store:store()});hooks.after=null;const actual=drain();
   assert.deepEqual(actual,expected);assert.ok(actual.logs.some(line=>line[0]==='warn'&&line[1]==='cleanup-phantom-collabs: aborted'));
   await same('stream_collaborator');assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,1);
  });

  // ------------------------------------------------------- reverse-mention lane
  const link=(n,channelN,key,handle)=>({id:id(n),channel_id:id(channelN),platform:'youtube',platform_channel_id:key,platform_handle:handle,discovered_at:at(1)});
  const reverse=(n,streamN,matched,name,over={})=>collab(n,streamN,name,{matched_channel_id:id(matched),review_status:'approved',source:'reverse_mention',...over});
  const footer='Lupinus Virtual Games\n花芽なずな https://www.youtube.com/@nazunakaga\n花芽すみれ https://www.youtube.com/@sumirekaga\n一ノ瀬うるは https://www.youtube.com/@uruhaichinose';
  const seedReverse=async()=>{
   await reset();ordinal=0;
   await put('channel',[
    channel(1,'kogara-toto','小雀とと',{aliases:['とと','kogara toto']}),
    channel(2,'kaga-nazuna','花芽なずな',{aliases:['花芽なずな','なずな']}),
    channel(3,'kaga-sumire','花芽すみれ',{aliases:['花芽すみれ','すみれ']}),
    channel(4,'ichinose-uruha','一ノ瀬うるは',{aliases:['一ノ瀬うるは','うるは']}),
    channel(5,'tsumugi-kokage','紡木こかげ',{aliases:['紡木こかげ','つむ']}),
    channel(6,'retired-talent','Retired Talent',{is_active:false,aliases:['retired talent']}),
    channel(7,'vspo-official','ぶいすぽっ！',{aliases:['ぶいすぽ']}),
   ]);
   await put('channel_platform_link',[link(11,1,'UCtoto0000000000000000001','@totokogara'),link(12,2,'UCnazuna00000000000000002','@nazunakaga'),link(13,3,'UCsumire00000000000000003','@sumirekaga'),link(14,4,'UCuruha000000000000000004','@uruhaichinose'),link(15,5,'UCkokage00000000000000005',null)]);
   const ended=(n,host,start,over={})=>stream(n,host,{actual_start_at:start,status:'ended',...over});
   await put('stream',[
    // Targets (ended) — the collaborator row chips the mentioner onto these.
    ended(101,2,at(20,'10:00:00.000000')),                                        // footer-only mention -> phantom
    ended(102,3,at(20,'10:00:00.000000')),                                        // title still names the host -> keep
    ended(103,4,at(21,'10:00:00.000000')),                                        // in-window description mention -> keep
    ended(104,4,at(22,'10:00:00.000000')),                                        // only mention is 6h+1s away -> phantom
    ended(105,4,at(23,'10:00:00.500000')),                                        // rounds to :01, source exactly 21600s -> keep
    ended(106,4,at(24,'10:00:00.499999')),                                        // rounds to :00, source rounds to 21601s -> phantom
    ended(107,6,at(20,'10:00:00.000000')),                                        // host inactive: tokens vanished -> phantom
    ended(108,2,null,{actual_start_at:null,scheduled_start_at:at(25,'10:00:00.000000')}), // scheduled anchor -> keep
    ended(109,2,null,{actual_start_at:null,scheduled_start_at:null,created_at:at(26,'10:00:00.000000')}), // created anchor, no source -> phantom
    stream(110,2,{status:'live',actual_start_at:at(27,'10:00:00.000000')}),       // live target: not this lane
    // Sources broadcast by the mentioner channels.
    ended(201,1,at(20,'11:00:00.000000'),{title:'雑談',description:footer}),
    ended(202,5,at(20,'09:00:00.000000'),{title:'#ぶいすぽGG with 花芽すみれ',description:footer}),
    ended(203,1,at(21,'12:00:00.000000'),{title:'APEX',description:'今日は うるは と一緒'}),
    ended(204,1,at(22,'16:00:01.000000'),{title:'一ノ瀬うるは とコラボ',description:null}),
    ended(205,1,at(23,'16:00:01.499999'),{title:'一ノ瀬うるは とコラボ',description:null}),
    ended(206,1,at(24,'16:00:00.500000'),{title:'一ノ瀬うるは とコラボ',description:null}),
    ended(207,1,at(20,'12:00:00.000000'),{title:'with Retired Talent',description:'retired talent'}),
    ended(208,1,null,{actual_start_at:null,scheduled_start_at:at(25,'04:00:00.000000'),title:'花芽なずな と',description:null,status:'scheduled'}),
    ended(209,1,at(27,'10:30:00.000000'),{title:'花芽なずな と',description:null}),
   ]);
   await put('stream_collaborator',[
    reverse(301,101,1,'小雀とと'),
    reverse(302,102,5,'紡木こかげ'),
    reverse(303,103,1,'小雀とと',{source:null}),                                   // legacy signature
    reverse(304,104,1,'小雀とと'),
    reverse(305,105,1,'小雀とと'),
    reverse(306,106,1,'小雀とと'),
    reverse(307,107,1,'小雀とと'),
    reverse(308,108,1,'小雀とと'),
    reverse(309,109,1,'小雀とと'),
    // Outside the lane.
    reverse(310,110,1,'小雀とと'),                                                 // target still live
    reverse(311,101,5,'紡木こかげ',{review_status:'rejected'}),                    // an admin rejected it
    reverse(312,104,5,'つむ'),                                                     // raw_name is not the display name
    reverse(313,106,5,'紡木こかげ',{source:'llm',match_score:0.9,confidence:0.8}), // LLM lane
    reverse(314,109,5,'紡木こかげ',{source:null,match_score:0.5}),                 // legacy row with a score
   ]);
  };
  await t.test('reverse lane: dry run matches the source decisions and writes nothing',async()=>{
   await seedReverse();const out=await both('--reverse-mentions','--dry-run');
   const s=summary(out,'cleanup_reverse_mention_phantoms_summary');
   assert.deepEqual({total_audited:s.total_audited,phantoms_found:s.phantoms_found,deleted:s.deleted,dry_run:s.dry_run},{total_audited:9,phantoms_found:5,deleted:0,dry_run:true});
   assert.deepEqual(out.logs.filter(line=>line[1]==='cleanup-reverse-mention-phantoms: phantom').map(line=>line[2].collaborator_id),[301,304,306,307,309].map(id));
   assert.equal(meters.writes,0);
  });
  await t.test('reverse lane: deletes the same rows and a re-run is a no-op',async()=>{
   await seedReverse();const out=await both('--reverse-mentions');
   assert.equal(summary(out,'cleanup_reverse_mention_phantoms_summary').deleted,5);
   assert.deepEqual((await d1.prepare('SELECT id FROM public__stream_collaborator ORDER BY id').all()).results.map(row=>row.id),[302,303,305,308,310,311,312,313,314].map(id));
   const again=await both('--reverse-mentions');const s=summary(again,'cleanup_reverse_mention_phantoms_summary');
   assert.deepEqual({total_audited:s.total_audited,phantoms_found:s.phantoms_found,deleted:s.deleted},{total_audited:4,phantoms_found:0,deleted:0});assert.equal(meters.writes,0);
  });
  await t.test('reverse lane: --limit and an empty candidate set match the source',async()=>{
   await seedReverse();const out=await both('--reverse-mentions','--limit','2');assert.equal(summary(out,'cleanup_reverse_mention_phantoms_summary').total_audited,2);
   await reset();const empty=await both('--reverse-mentions');
   assert.deepEqual(summary(empty,'cleanup_reverse_mention_phantoms_summary'),{total_audited:0,phantoms_found:0,deleted:0,dry_run:false,source_rows:0,source_bytes:0});
   assert.ok(!empty.logs.some(line=>line[1]==='cleanup-reverse-mention-phantoms: sources loaded'));
  });
  await t.test('reverse lane: a mentioner channel history is never read or returned',async()=>{
   await seedReverse();
   // Three years of unrelated broadcasts by the mentioner channels, plus unrelated collaborator rows.
   await put('stream',Array.from({length:3000},(_,n)=>stream(50000+n,n%2?1:5,{actual_start_at:'202'+(3+n%3)+'-0'+(1+n%8)+'-'+String(1+n%27).padStart(2,'0')+'T0'+(n%10)+':00:00.000000Z',title:'過去配信 '+n,description:'花芽なずな 花芽すみれ 一ノ瀬うるは '+'x'.repeat(600)})));
   await put('stream_collaborator',Array.from({length:3000},(_,n)=>collab(60000+n,50000+n,'llm person '+n,{source:'llm',confidence:0.7,match_score:0.6,matched_channel_id:id(2+n%3),review_status:'approved'})));
   const texts=[];hooks.after=(sql,value)=>{for(const result of Array.isArray(value)?value:[value])for(const row of result.results??[])if('title' in row)texts.push(row.id);};
   const out=await both('--reverse-mentions','--dry-run');hooks.after=null;const s=summary(out,'cleanup_reverse_mention_phantoms_summary');
   assert.equal(s.total_audited,9);assert.equal(s.source_rows,6,'201/207, 202, 203, 205 and 208 are the only in-window sources');assert.ok(s.source_bytes<2000);
   assert.ok(texts.every(value=>Number(value.slice(-5))<50000),'no out-of-window stream text may cross the boundary');
   t.diagnostic(JSON.stringify({case:'reverseLaneLarge',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes,source_rows:s.source_rows,source_bytes:s.source_bytes}));
   assert.ok(meters.reads<600,'reverse lane read '+meters.reads+' rows on a fixture with 6,000 unrelated rows');
   assert.ok(meters.bytes<40000,'reverse lane returned '+meters.bytes+' bytes');
  });
  await t.test('both lanes: one-row pages, tied timestamps and split id chunks change nothing',async()=>{
   // PostgreSQL leaves equal created_at values in no particular order, so the
   // tie is compared between two native runs rather than against the source.
   for(const flags of [['--dry-run'],['--reverse-mentions','--dry-run'],['--limit','5','--dry-run'],['--reverse-mentions','--limit','5','--dry-run']]){
    await (flags.includes('--reverse-mentions')?seedReverse():seedRegex());
    await d1.prepare('UPDATE public__stream_collaborator SET created_at=? WHERE id IN(?,?,?)').bind(at(3,'00:00:02.000001'),id(302),id(303),id(304)).run();
    limits=undefined;const whole=await native(...flags);const calls=meters.calls;
    limits={candidatePage:2,idChunk:2,pageBytes:1000};meter();let paged;try{paged=await native(...flags);}finally{limits=undefined;}
    assert.deepEqual(paged,whole,flags.join(' '));assert.ok(meters.calls>=calls+2,'small bounds really paged: '+meters.calls+' calls against '+calls);
   }
   await assert.rejects(async()=>r.createD1PhantomCleanupStore(h.binding,{textProfile:r.POSTGRES_TEXT_PROFILE.id,limits:{candidatePage:5001}}),/page bound/);
   // A single row above the byte budget is refused in SQL, never truncated.
   await seedRegex();limits={pageBytes:1};process.argv=[...ARGV,'--dry-run'];try{await assert.rejects(r.run({signal:signal(),store:store()}),/malformed JSON/);}finally{limits=undefined;}drain();
   await assert.rejects(async()=>r.createD1PhantomCleanupStore(h.binding,{textProfile:'other'}),/configuration/);
  });
  await t.test('reverse lane: every query is served by an index',async()=>{
   await seedReverse();const plans=[];const seen=new Set();
   const explain=async(sql,batch)=>{for(const text of batch??[sql]){if(text==='batch'||seen.has(text))continue;seen.add(text);const numbered=[...text.matchAll(/\?(\d+)/g)].map(m=>Number(m[1])),params=Array(numbered.length?Math.max(...numbered):(text.match(/\?/g)??[]).length).fill('[]');plans.push('-- '+text.replace(/\s+/g,' ').slice(0,60),...await h.plan(text,...params));}};
   hooks.before=explain;await native('--reverse-mentions');await seedRegex();hooks.before=explain;await native();hooks.before=null;
   assert.equal(seen.size,7,'two candidate pages, two text pages, the roster read and two guarded deletes');
   // Aliases of real tables in these queries; CTE and json_each scans are bounded inputs.
   const scans=plans.filter(line=>/^SCAN (sc|s|c|l|public__\w+)\b/.test(line));
   assert.deepEqual(scans,[],'table scans: '+JSON.stringify(plans));t.diagnostic(JSON.stringify({case:'queryPlans',plans}));
   assert.ok(plans.some(line=>line.includes('app_worker_stream_channel_anchor')),JSON.stringify(plans));
   assert.ok(plans.some(line=>line.includes('public__stream_collaborator_source_idx')),JSON.stringify(plans));
  });
  await t.test('reverse lane: failed delete rolls back; lost acknowledgement and stale rows are not retried or deleted',async()=>{
   await seedReverse();await d1.prepare("CREATE TRIGGER fixture_fail BEFORE DELETE ON public__stream_collaborator WHEN OLD.id='"+id(307)+"' BEGIN SELECT RAISE(ABORT,'fixture failure');END").run();
   try{process.argv=[...ARGV,'--reverse-mentions'];meter();await assert.rejects(r.run({signal:signal(),store:store()}));}finally{await d1.prepare('DROP TRIGGER fixture_fail').run();}
   assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,14);assert.equal(f.pgCalls,0);

   await seedReverse();drain();meter();hooks.after=sql=>{if(sql==='batch')throw Error('lost acknowledgement');};
   await assert.rejects(r.run({signal:signal(),store:store()}),/lost acknowledgement/);hooks.after=null;
   assert.equal(meters.queries.filter(sql=>/^DELETE/.test(sql)).length,1);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,9);

   await seedReverse();drain();let changed=false;
   hooks.before=async sql=>{if(sql==='batch'&&!changed){changed=true;await d1.prepare("UPDATE public__stream_collaborator SET review_status='rejected' WHERE id=?").bind(id(301)).run();await d1.prepare("UPDATE public__stream SET status='live' WHERE id=?").bind(id(104)).run();}};
   const out=await native('--reverse-mentions');hooks.before=null;const s=summary(out,'cleanup_reverse_mention_phantoms_summary');
   assert.equal(s.phantoms_found,5);assert.equal(s.deleted,3,'a rejected row and a row whose stream went live again are left alone');
  });
  await t.test('reverse lane: an oversized roster or malformed page fails closed before any delete',async()=>{
   await seedReverse();drain();meter();hooks.mutate=(value,sql)=>sql!=='batch'&&/anchor_epoch/.test(sql)&&/public__stream_collaborator/.test(sql)?{...value,results:value.results.map(row=>({...row,anchor_epoch:'not-a-number'}))}:value;
   process.argv=[...ARGV,'--reverse-mentions'];await assert.rejects(r.run({signal:signal(),store:store()}),/Invalid/);hooks.mutate=null;
   assert.equal(meters.writes,0);assert.equal((await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first()).n,14);
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seedReverse();const expected=await original('--reverse-mentions','--dry-run');
   process.argv=[...ARGV,'--reverse-mentions','--dry-run'];meter();await source(()=>r.run({signal:signal()}));const actual=drain();
   assert.deepEqual(actual,expected);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await seedRegex();const regexExpected=await original('--dry-run');process.argv=[...ARGV,'--dry-run'];await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),regexExpected);
   process.argv=[...ARGV];await assert.rejects(r.run({signal:signal(),store:{}}),/complete phantom cleanup store/);
  });
 }finally{process.argv=savedArgv;process.exitCode=savedExit;await h.dispose();}
});
