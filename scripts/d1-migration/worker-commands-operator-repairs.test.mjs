// Operator repairs (cutover prerequisite S2): youtube-status-mode,
// external-live-control, end-and-hide-stream and collaborator-delete. Each
// command runs once through its PostgreSQL store (PGlite, with the 0097 mode
// barrier installed from the migration text) and once through its native D1
// store, from the same seeded state; the printed result (bar `storage`), the
// refusal and every touched table must be identical.
//
// Failure modes fixed before implementation:
//  - without --apply nothing is written on either backend;
//  - a transition the YouTube status runbook forbids is refused with its rule
//    before any write, and the database's own barrier still refuses one that
//    becomes invalid between the read and the write;
//  - end-and-hide-stream has the documented repair's exact effects (ended at
//    the provider end, evidence 2, no viewer count, hidden upstream_gone, one
//    live→ended history row) and touches no row that is not visibly live;
//  - collaborator-delete removes exactly the inspected row, never one whose
//    stream or name changed meanwhile;
//  - on D1 a lost or malformed acknowledgement is an unknown outcome: one
//    request, no retry, and the printed next step is to inspect. An empty
//    RETURNING list means "nothing changed" only when the receipt's write
//    counts are zero too;
//  - the native path never reaches PostgreSQL.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHarness,id,root,stampMs} from './worker-commands-harness.mjs';

const NOW=Date.parse('2026-09-30T12:10:00.000Z');
const tables=['channel','channel_platform_link','stream','stream_status_history','external_streamer','stream_collaborator','youtube_status_control','youtube_admission_day','external_live_control'];
const STATUS_FUNCTIONS=['youtube_charge_dates','lock_youtube_admission','set_youtube_status_mode'];
const at=(day,time='00:00:00.000000')=>'2026-09-'+String(day).padStart(2,'0')+'T'+time+'Z';
const GHOST='0WpgGp7UpW8',WAITING='igyxYb2eVHU';
const EVIDENCE='watch page: isLiveNow=false, isUnlisted=true, endTimestamp 2026-09-30T08:47:04+00:00';
const REASON='duplicate row holds the stream/name unique index',SEEN='title and description read in full: the name is not a co-streamer';

test('operator repair commands: native D1 stores match the PostgreSQL path',async t=>{
 const h=await createHarness({name:'worker-operator-repairs',tables,nowMs:NOW,
  // The mode barrier is the reviewed 0097 source; only its clock reads the fixture clock.
  prelude:async pg=>{
   await pg.exec(`CREATE TABLE test_clock(t timestamptz NOT NULL);INSERT INTO test_clock VALUES('${stampMs(NOW)}');
    CREATE FUNCTION public.test_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT t FROM public.test_clock'`);
   const src=readFileSync(root+'packages/db/migrations/0097_youtube_status_admission.sql','utf8');
   for(const name of STATUS_FUNCTIONS)await pg.exec(src.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?AS (\\$\\w*\\$)[\\s\\S]*?\\1;'))[0].replaceAll('clock_timestamp()','public.test_now()'));
  },
  entry:`
  export {runYouTubeStatusMode} from './apps/worker/src/cli/youtube-status-mode.ts';
  export {runExternalLiveControl} from './apps/worker/src/cli/external-live-control.ts';
  export {runEndAndHideStream} from './apps/worker/src/cli/end-and-hide-stream.ts';
  export {runCollaboratorDelete} from './apps/worker/src/cli/collaborator-delete.ts';
  export * as d1Stores from './apps/worker/src/lib/commands/d1-operator-repairs.ts';
  export * as pgStores from './apps/worker/src/lib/commands/postgres-operator-repairs.ts';`});
 const {r,f,pg,d1,put,same,meter,meters,hooks,reset,drain}=h;
 // A PostgreSQL transaction reads the fixture clock too (the harness pins only autocommit queries).
 const rawTx=pg.transaction.bind(pg);
 pg.transaction=fn=>rawTx(tx=>{const query=tx.query.bind(tx);tx.query=(sql,params,...rest)=>query(sql.replaceAll(/\bnow\(\)/g,"TIMESTAMPTZ '"+stampMs(f.now)+"'"),params,...rest);return fn(tx);});
 const setNow=async ms=>{f.now=ms;await pg.query('UPDATE test_clock SET t=$1',[stampMs(ms)]);};
 const signal=()=>new AbortController().signal;
 const COMMANDS={
  'youtube-status-mode':{key:'youtubeStatusMode',run:a=>r.runYouTubeStatusMode(a),d1:()=>r.d1Stores.createD1YouTubeStatusModeStore(h.binding),pg:()=>r.pgStores.createPostgresYouTubeStatusModeStore()},
  'external-live-control':{key:'externalLiveControl',run:a=>r.runExternalLiveControl(a),d1:()=>r.d1Stores.createD1ExternalLiveControlStore(h.binding),pg:()=>r.pgStores.createPostgresExternalLiveControlStore()},
  'end-and-hide-stream':{key:'endAndHideStream',run:a=>r.runEndAndHideStream(a),d1:()=>r.d1Stores.createD1EndAndHideStore(h.binding),pg:()=>r.pgStores.createPostgresEndAndHideStore()},
  'collaborator-delete':{key:'collaboratorDelete',run:a=>r.runCollaboratorDelete(a),d1:()=>r.d1Stores.createD1CollaboratorDeleteStore(h.binding),pg:()=>r.pgStores.createPostgresCollaboratorDeleteStore()},
 };
 const outcome=async fn=>{try{return {value:await fn()};}catch(error){return {error:error.message};}};
 const lines=out=>out.console.map(args=>JSON.parse(args[0]));
 /** The PostgreSQL path through an explicit (possibly wrapped) PostgreSQL store. */
 const viaPg=async(cmd,args,wrap)=>{const c=COMMANDS[cmd];drain();const res=await h.source(()=>outcome(()=>c.run({args,signal:signal(),store:wrap(c.pg())})));return {...res,lines:lines(drain())};};
 /** The PostgreSQL path as the CLI runs it: no store argument selects the PostgreSQL store. */
 const viaDefault=async(cmd,args)=>{const c=COMMANDS[cmd];drain();const res=await h.source(()=>outcome(()=>c.run({args,signal:signal()})));return {...res,lines:lines(drain())};};
 // PGlite parses date columns into Date objects, so the two control tables compare through explicit text.
 const CONTROL_SQL={
  youtube_status_control:[`SELECT mode,generation::text generation,to_char(entered_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') entered_at,dispatch_paused::int dispatch_paused,
    to_char(dispatch_paused_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') dispatch_paused_at,strict_since::text strict_since,reconciled_generation::text reconciled_generation,
    to_char(reconciled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') reconciled_at FROM youtube_status_control`,
   'SELECT mode,CAST(generation AS TEXT) generation,entered_at,dispatch_paused,dispatch_paused_at,strict_since,CAST(reconciled_generation AS TEXT) reconciled_generation,reconciled_at FROM public__youtube_status_control'],
  external_live_control:['SELECT enabled::int enabled,twitch_day::text twitch_day,twitch_requests FROM external_live_control','SELECT enabled,twitch_day,twitch_requests FROM public__external_live_control'],
 };
 const compareTable=async name=>{
  if(CONTROL_SQL[name]){const [source,target]=CONTROL_SQL[name];assert.deepEqual((await d1.prepare(target).all()).results,(await pg.query(source)).rows,name);return;}
  await same(name,name==='stream_status_history'?{order:'stream_id,to_status',omit:['id']}:undefined);
 };
 // An unknown outcome's thrown message ends with the backend's own cause; the rest must match.
 const errorText=error=>error?.replace(/ \(cause: [\s\S]*\)$/,'');
 const viaD1=async(cmd,args,wrap=s=>s)=>{const c=COMMANDS[cmd];drain();f.pgCalls=0;meter();const res=await outcome(()=>c.run({args,store:wrap(c.d1()),signal:signal()}));assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return {...res,lines:lines(drain())};};
 const neutral=(cmd,out,storage)=>{
  assert.equal(out.lines.length,1,'exactly one JSON result line: '+JSON.stringify(out));
  const value=out.lines[0][COMMANDS[cmd].key];assert.ok(value,'result key');assert.equal(value.storage,storage);
  const {storage:_,...rest}=value;return rest;
 };
 /** Same command and arguments on both backends from the same state: same result, same rows. */
 const both=async(cmd,args,compare=[],{wrapPg,wrapD1}={})=>{
  const expected=wrapPg?await viaPg(cmd,args,wrapPg):await viaDefault(cmd,args);
  const actual=await viaD1(cmd,args,wrapD1);
  assert.deepEqual(neutral(cmd,actual,'d1'),neutral(cmd,expected,'postgres'));
  assert.equal(errorText(actual.error),errorText(expected.error));
  for(const name of compare)await compareTable(name);
  return neutral(cmd,actual,'d1');
 };
 const result=out=>Object.values(out.lines[0])[0];

 // ------------------------------------------------------------------ youtube-status-mode
 const control=over=>({id:true,mode:'fallback',generation:9,strict_since:'2026-09-25',entered_at:'2026-09-25T07:05:32.000000Z',dispatch_paused:false,...over});
 const setControl=async values=>{const keys=Object.keys(values);
  await pg.query('UPDATE youtube_status_control SET '+keys.map((k,i)=>'"'+k+'"=$'+(i+1)).join(','),Object.values(values));
  await d1.prepare('UPDATE public__youtube_status_control SET '+keys.map(k=>'"'+k+'"=?').join(',')).bind(...Object.values(values).map(v=>typeof v==='boolean'?Number(v):v)).run();};
 const seedStatus=async over=>{await reset();await setNow(NOW);await put('youtube_status_control',[control(over)]);};
 const MODE='youtube-status-mode',move=(g,mode,pause,...rest)=>['--generation',String(g),'--mode',mode,pause,...rest];
 try{
  await t.test('youtube-status-mode: shows and plans without writing',async()=>{
   await seedStatus();
   const shown=await both(MODE,[],['youtube_status_control']);
   assert.deepEqual(shown,{status:'current',current:{mode:'fallback',generation:9,enteredAt:'2026-09-25T07:05:32.000000Z',dispatchPaused:false,dispatchPausedAt:null,
    strictSince:'2026-09-25',reconciledGeneration:null,reconciledAt:null},databaseNow:'2026-09-30T12:10:00.000000Z',next:shown.next});
   assert.equal(meters.writes,0);
   const planned=await both(MODE,move(9,'fallback','--paused'),['youtube_status_control']);
   assert.equal(planned.status,'planned');assert.deepEqual(planned.planned,{generation:10,mode:'fallback',dispatchPaused:true,enteredAt:'2026-09-25T07:05:32.000000Z',dispatchPausedAt:'at commit',strictSince:'2026-09-25'});
   assert.equal(planned.apply,'tsukimi-worker youtube-status-mode --generation 9 --mode fallback --paused --apply');
   assert.equal(meters.writes,0,'a plan writes nothing');
  });
  await t.test('youtube-status-mode: the runbook fallback path applies one generation at a time; forbidden steps are refused',async()=>{
   await seedStatus({mode:'fast'});
   for(const [args,rule] of [[move(9,'fallback','--unpaused','--drained','--apply'),'pause-before-switch'],[move(9,'legacy','--paused','--apply'),'legacy-after-activation'],[move(8,'fast','--paused','--apply'),'stale-generation']]){
    const out=await both(MODE,args,['youtube_status_control']);assert.equal(out.status,'refused');assert.equal(out.refused.rule,rule);assert.equal(meters.writes,0);
   }
   const paused=await both(MODE,move(9,'fast','--paused','--apply'),['youtube_status_control']);
   assert.equal(paused.status,'applied');assert.equal(paused.generation,10);
   const undrained=await both(MODE,move(10,'fallback','--unpaused','--apply'),['youtube_status_control']);assert.equal(undrained.refused.rule,'drain-not-attested');
   await setNow(NOW+60_000);
   const fallback=await both(MODE,move(10,'fallback','--unpaused','--drained','--apply'),['youtube_status_control']);
   assert.equal(fallback.status,'applied');assert.equal(fallback.generation,11);
   const row=(await d1.prepare('SELECT mode,generation,dispatch_paused,dispatch_paused_at,entered_at FROM public__youtube_status_control').first());
   assert.deepEqual(row,{mode:'fallback',generation:11,dispatch_paused:0,dispatch_paused_at:null,entered_at:stampMs(NOW+60_000)});
  });
  await t.test('youtube-status-mode: maintenance needs a fresh reconciliation of its generation before it can leave',async()=>{
   await seedStatus();
   const emergency=await both(MODE,move(9,'maintenance','--paused','--apply'),['youtube_status_control']);assert.equal(emergency.status,'applied');
   const opened=await both(MODE,move(10,'maintenance','--unpaused','--drained','--apply'),['youtube_status_control']);assert.equal(opened.generation,11);
   const early=await both(MODE,move(11,'fallback','--unpaused','--drained','--apply'),['youtube_status_control']);assert.equal(early.refused.rule,'reconciliation-required');
   await setControl({reconciled_generation:11,reconciled_at:stampMs(NOW-600_001)});
   const stale=await both(MODE,move(11,'fallback','--unpaused','--drained','--apply'),['youtube_status_control']);assert.equal(stale.refused.rule,'reconciliation-required');
   await setControl({reconciled_at:stampMs(NOW-600_000)});
   const left=await both(MODE,move(11,'fallback','--unpaused','--drained','--apply'),['youtube_status_control']);assert.equal(left.status,'applied');assert.equal(left.generation,12);
  });
  await t.test('youtube-status-mode: initial activation only in the drained fresh-Pacific-day window, with evidence initialization',async()=>{
   const midnight=Date.parse('2026-09-30T07:00:00.000Z');
   const seed=async()=>{await seedStatus({mode:'legacy',strict_since:null,generation:3,dispatch_paused:true,dispatch_paused_at:stampMs(midnight-36_000)});
    await put('channel',[{id:id(1),slug:'juno',display_name:'Juno',primary_platform:'youtube',review_status:'approved',is_active:true,created_at:at(1),updated_at:at(1)}]);
    await put('stream',[{id:id(11),channel_id:id(1),platform:'youtube',platform_video_id:'live0000011',title:'live',status:'live',actual_start_at:at(30,'06:50:00.000000'),created_at:at(30),updated_at:at(30)}]);};
   await seed();await setNow(midnight+60_000);
   const early=await both(MODE,move(3,'fast','--unpaused','--drained','--apply'),['youtube_status_control','stream']);assert.equal(early.refused.rule,'activation-window');
   await setNow(midnight+180_000);
   const on=await both(MODE,move(3,'fast','--unpaused','--drained','--apply'),['youtube_status_control','stream']);
   assert.equal(on.status,'applied');assert.equal(on.generation,4);
   assert.deepEqual(await d1.prepare('SELECT mode,strict_since,dispatch_paused FROM public__youtube_status_control').first(),{mode:'fast',strict_since:'2026-09-30',dispatch_paused:0});
   assert.equal(await d1.prepare('SELECT youtube_evidence n FROM public__stream').first('n'),1,'live rows gain start evidence at activation');
  });
  await t.test('youtube-status-mode: the database barrier still refuses a transition that went stale after the read',async()=>{
   await seedStatus();
   // Another operator commits a generation between this command's read and its write.
   const racing=bump=>store=>({...store,inspect:async(...a)=>{const read=await store.inspect(...a);await bump();return read;}});
   const out=await both(MODE,move(9,'fallback','--paused','--apply'),['youtube_status_control'],{
    wrapPg:racing(()=>pg.query('UPDATE youtube_status_control SET generation=generation+1')),
    wrapD1:racing(()=>d1.prepare('UPDATE public__youtube_status_control SET generation=generation+1').run())});
   assert.equal(out.status,'unknown');assert.match(out.next,/inspect/i);
   assert.equal(await d1.prepare('SELECT generation n FROM public__youtube_status_control').first('n'),10,'only the other operator\'s change landed');
  });
  await t.test('youtube-status-mode: a lost or malformed D1 acknowledgement is unknown, sent once, and a repeat is refused by the generation',async()=>{
   await seedStatus();
   hooks.after=sql=>{if(sql==='batch')throw Error('lost acknowledgement');};
   const lost=await viaD1(MODE,move(9,'fallback','--paused','--apply'));hooks.after=null;
   assert.match(lost.error,/outcome is unknown/);assert.equal(result(lost).status,'unknown');
   assert.equal(meters.queries.filter(q=>/INSERT INTO app_youtube_mode_command/.test(q)).length,1,'never retried');
   assert.equal(await d1.prepare('SELECT generation n FROM public__youtube_status_control').first('n'),10,'the lost batch had committed');
   const again=await viaD1(MODE,move(9,'fallback','--paused','--apply'));assert.equal(result(again).refused.rule,'stale-generation');
   await seedStatus();hooks.mutate=(value,sql)=>{if(sql==='batch')value[1].results=[];return value;};
   const malformed=await viaD1(MODE,move(9,'fallback','--paused','--apply'));hooks.mutate=null;
   assert.equal(result(malformed).status,'unknown');assert.match(malformed.error,/outcome is unknown/);
  });
  await t.test('youtube-status-mode: invalid arguments fail before any read on both backends',async()=>{
   await seedStatus();
   for(const args of [['--apply'],move(9,'Fallback','--paused'),['--generation','09','--mode','fallback','--paused']]){
    const expected=await viaDefault(MODE,args);meter();const actual=await viaD1(MODE,args);
    assert.match(actual.error,/youtube-status-mode argument/);assert.equal(actual.error,expected.error);assert.equal(meters.calls,0);assert.deepEqual(actual.lines,[]);assert.equal(f.pgCalls,0);
   }
  });

  // ---------------------------------------------------------------- external-live-control
  const LIVE='external-live-control';
  await t.test('external-live-control: shows, plans, enables and disables the one control row',async()=>{
   await reset();await put('external_live_control',[{id:true,enabled:false,twitch_day:'2026-09-30',twitch_requests:7}]);
   const shown=await both(LIVE,[],['external_live_control']);
   assert.deepEqual({status:shown.status,current:shown.current},{status:'current',current:{enabled:false,twitchDay:'2026-09-30',twitchRequests:7}});
   const planned=await both(LIVE,['--enable'],['external_live_control']);
   assert.equal(planned.status,'planned');assert.deepEqual(planned.planned,{enabled:true});assert.equal(planned.apply,'tsukimi-worker external-live-control --enable --apply');assert.equal(meters.writes,0);
   const on=await both(LIVE,['--enable','--apply'],['external_live_control']);assert.equal(on.status,'applied');assert.deepEqual(on.after,{enabled:true,twitchDay:'2026-09-30',twitchRequests:7});
   const again=await both(LIVE,['--enable','--apply'],['external_live_control']);assert.equal(again.status,'unchanged');assert.equal(meters.writes,0);
   const off=await both(LIVE,['--disable','--apply'],['external_live_control']);assert.equal(off.status,'applied');assert.equal(off.after.enabled,false);
   assert.equal(await d1.prepare('SELECT enabled n FROM public__external_live_control').first('n'),0);
  });
  await t.test('external-live-control: a missing row, a concurrent toggle and a lost acknowledgement change nothing further',async()=>{
   await reset();
   const missing=await both(LIVE,['--enable','--apply'],['external_live_control']);assert.equal(missing.refused.rule,'missing-control');
   await put('external_live_control',[{id:true,enabled:false,twitch_day:'2026-09-30',twitch_requests:0}]);
   const toggled=store=>({...store,inspect:async(...a)=>{const read=await store.inspect(...a);await pg.query('UPDATE external_live_control SET enabled=true');await d1.prepare('UPDATE public__external_live_control SET enabled=1').run();return read;}});
   const raced=await viaD1(LIVE,['--enable','--apply'],toggled);assert.equal(result(raced).refused.rule,'changed-since-inspect');
   await d1.prepare('UPDATE public__external_live_control SET enabled=0').run();
   hooks.after=sql=>{if(sql==='batch')throw Error('lost acknowledgement');};
   const lost=await viaD1(LIVE,['--enable','--apply']);hooks.after=null;
   assert.equal(result(lost).status,'unknown');assert.match(lost.error,/outcome is unknown/);assert.equal(meters.queries.filter(q=>/UPDATE public__external_live_control/.test(q)).length,1);
  });

  // ---------------------------------------------------------------- end-and-hide-stream
  const END='end-and-hide-stream',endAt='2026-09-30T08:47:04Z',endStamp='2026-09-30T08:47:04.000000Z';
  const ghost=(n,video,over={})=>({id:id(n),channel_id:id(1),platform:'youtube',platform_video_id:video,title:'雑談 '+n,status:'live',
   actual_start_at:at(30,'06:00:00.000000'),concurrent_viewers:219,youtube_evidence:1,is_hidden:false,created_at:at(30),updated_at:at(30,'08:40:00.000000'),...over});
  const seedGhosts=async()=>{await reset();await setNow(NOW);
   await put('channel',[{id:id(1),slug:'juno',display_name:'Juno',primary_platform:'youtube',review_status:'approved',is_active:true,created_at:at(1),updated_at:at(1)}]);
   await put('stream',[ghost(101,GHOST),ghost(102,WAITING,{status:'scheduled',actual_start_at:null,scheduled_start_at:at(30,'05:00:00.000000'),concurrent_viewers:null}),
    ghost(103,'hidden00103',{is_hidden:true,hidden_reason:null}),ghost(104,'ended000104',{youtube_evidence:2}),ghost(105,'nostart0105',{actual_start_at:null}),ghost(106,'twinA000106')]);};
  const endArgs=(video=GHOST,...rest)=>['--video-id',video,'--end-at',endAt,'--evidence',EVIDENCE,...rest];
  await t.test('end-and-hide-stream: inspects and plans without writing',async()=>{
   await seedGhosts();
   const shown=await both(END,['--video-id',GHOST],['stream','stream_status_history']);
   assert.equal(shown.status,'current');assert.equal(shown.blockedBy,null);assert.equal(shown.current.status,'live');assert.equal(shown.current.concurrentViewers,219);
   const planned=await both(END,endArgs(),['stream','stream_status_history']);
   assert.equal(planned.status,'planned');
   assert.deepEqual(planned.planned,{status:'ended',actualEndAt:endStamp,youtubeEvidence:2,concurrentViewers:null,isHidden:true,hiddenReason:'upstream_gone',history:{from:'live',to:'ended'}});
   assert.equal(meters.writes,0);
  });
  await t.test('end-and-hide-stream: applies the documented repair exactly, once',async()=>{
   await seedGhosts();
   const applied=await both(END,endArgs(GHOST,'--apply'),['stream','stream_status_history']);
   assert.equal(applied.status,'applied');assert.equal(applied.historyRows,1);
   assert.deepEqual(await d1.prepare('SELECT status,actual_start_at,actual_end_at,youtube_evidence,concurrent_viewers,is_hidden,hidden_reason,updated_at FROM public__stream WHERE id=?').bind(id(101)).first(),
    {status:'ended',actual_start_at:at(30,'06:00:00.000000'),actual_end_at:endStamp,youtube_evidence:2,concurrent_viewers:null,is_hidden:1,hidden_reason:'upstream_gone',updated_at:stampMs(NOW)});
   assert.deepEqual((await d1.prepare('SELECT stream_id,from_status,to_status,transitioned_at FROM public__stream_status_history').all()).results,[{stream_id:id(101),from_status:'live',to_status:'ended',transitioned_at:stampMs(NOW)}]);
   const again=await both(END,endArgs(GHOST,'--apply'),['stream','stream_status_history']);assert.equal(again.refused.rule,'not-live');assert.equal(meters.writes,0);
   // The documented PostgreSQL repair, run by hand on an identical twin row (PostgreSQL only), has the same effect.
   await pg.query('BEGIN');
   await pg.query("SELECT pg_advisory_xact_lock(hashtextextended('youtube-stream:'||$1,97002))",['twinA000106']);
   await pg.query("UPDATE stream SET status='ended',actual_end_at=$2,youtube_evidence=2,concurrent_viewers=NULL,is_hidden=true,hidden_reason='upstream_gone',updated_at=now() WHERE id=$1",[id(106),endStamp]);
   await pg.query("INSERT INTO stream_status_history(stream_id,from_status,to_status,transitioned_at) VALUES($1,'live','ended',now())",[id(106)]);
   await pg.query('COMMIT');
   const project=async n=>{const {rows:[row]}=await pg.query(`SELECT status::text,actual_start_at,actual_end_at,youtube_evidence,concurrent_viewers,is_hidden,hidden_reason,updated_at,
     (SELECT array_agg(from_status::text||'>'||to_status::text||'@'||transitioned_at) FROM stream_status_history WHERE stream_id=s.id) history FROM stream s WHERE id=$1`,[id(n)]);return row;};
   assert.deepEqual(await project(101),await project(106));
  });
  await t.test('end-and-hide-stream: refuses every row the repair must not touch',async()=>{
   await seedGhosts();
   for(const [video,rule,end] of [[WAITING,'not-live',endAt],['hidden00103','hidden',endAt],['ended000104','end-evidence-recorded',endAt],['nostart0105','no-start',endAt],
    [GHOST,'end-before-start','2026-09-30T05:59:59Z'],[GHOST,'end-in-future','2026-09-30T12:10:00.000001Z'],['missing0000','not-found',endAt]]){
    const out=await both(END,['--video-id',video,'--end-at',end,'--evidence',EVIDENCE,'--apply'],['stream','stream_status_history']);
    assert.equal(out.status,'refused',video);assert.equal(out.refused.rule,rule,video);assert.equal(meters.writes,0,video);
   }
  });
  await t.test('end-and-hide-stream: a row that changes after the read is left alone; a lost acknowledgement is not retried',async()=>{
   await seedGhosts();
   const endedMeanwhile=run=>store=>({...store,inspect:async(...a)=>{const read=await store.inspect(...a);await run();return read;}});
   const raced=await both(END,endArgs(GHOST,'--apply'),['stream','stream_status_history'],{
    wrapPg:endedMeanwhile(()=>pg.query("UPDATE stream SET status='ended',youtube_evidence=2 WHERE id=$1",[id(101)])),
    wrapD1:endedMeanwhile(()=>d1.prepare("UPDATE public__stream SET status='ended',youtube_evidence=2 WHERE id=?").bind(id(101)).run())});
   assert.equal(raced.refused.rule,'changed-since-inspect');
   await seedGhosts();hooks.after=sql=>{if(sql==='batch')throw Error('lost acknowledgement');};
   const lost=await viaD1(END,endArgs(GHOST,'--apply'));hooks.after=null;
   assert.equal(result(lost).status,'unknown');assert.match(lost.error,/outcome is unknown/);assert.match(result(lost).next,/end-and-hide-stream --video-id 0WpgGp7UpW8$/);
   assert.equal(meters.queries.filter(q=>/UPDATE public__stream SET/.test(q)).length,1,'never retried');
   await seedGhosts();hooks.mutate=(value,sql)=>{if(sql==='batch')value[1].results=[];return value;};
   const malformed=await viaD1(END,endArgs(GHOST,'--apply'));hooks.mutate=null;
   assert.equal(result(malformed).status,'unknown');
  });

  // ---------------------------------------------------------------- collaborator-delete
  const DEL='collaborator-delete';
  const seedChips=async()=>{await reset();
   await put('channel',[{id:id(1),slug:'juno',display_name:'Juno',primary_platform:'youtube',review_status:'approved',is_active:true,created_at:at(1),updated_at:at(1)},
    {id:id(2),slug:'toto',display_name:'Toto',primary_platform:'youtube',review_status:'approved',is_active:true,created_at:at(1),updated_at:at(1)}]);
   await put('stream',[ghost(201,'collab00201',{status:'ended',youtube_evidence:2})]);
   await put('external_streamer',[{id:id(401),raw_name:'kkb_yumi',platform:'youtube',platform_handle:'kkb_yumi',review_status:'approved',created_at:at(1),updated_at:at(1)}]);
   await put('stream_collaborator',[
    {id:id(301),stream_id:id(201),raw_name:'kkb_yumi',external_streamer_id:id(401),confidence:1,review_status:'pending',source:'regex',created_at:at(30,'01:00:00.000001')},
    {id:id(302),stream_id:id(201),raw_name:'Toto',matched_channel_id:id(2),confidence:1,review_status:'approved',source:'reverse_mention',created_at:at(30,'01:00:00.000002')}]);};
  const delArgs=(n=301,...rest)=>['--collaborator-id',id(n),'--reason',REASON,'--evidence',SEEN,...rest];
  const APPROVED=['--apply','--approved-by','stream-deletion-approver: description read in full, no co-streamer'];
  await t.test('collaborator-delete: plans, then deletes exactly the inspected row',async()=>{
   await seedChips();
   const planned=await both(DEL,delArgs(),['stream_collaborator']);
   assert.equal(planned.status,'planned');
   assert.deepEqual(planned.collaborator,{collaboratorId:id(301),streamId:id(201),rawName:'kkb_yumi',reviewStatus:'pending',source:'regex',matchedChannelId:null,
    externalStreamerId:id(401),platform:'youtube',videoId:'collab00201',title:'雑談 201',channel:'Juno'});
   assert.equal(meters.writes,0);
   const applied=await both(DEL,delArgs(301,...APPROVED),['stream_collaborator']);
   assert.equal(applied.status,'applied');assert.equal(applied.approvedBy,APPROVED[2]);assert.equal(applied.deleted.collaboratorId,id(301));
   assert.deepEqual((await d1.prepare('SELECT id FROM public__stream_collaborator').all()).results.map(row=>row.id),[id(302)]);
   const gone=await both(DEL,delArgs(301,...APPROVED),['stream_collaborator']);assert.equal(gone.refused.rule,'not-found');
  });
  await t.test('collaborator-delete: a row renamed after the read survives; a lost acknowledgement is not retried',async()=>{
   await seedChips();
   const renamed=run=>store=>({...store,inspect:async(...a)=>{const read=await store.inspect(...a);await run();return read;}});
   const raced=await both(DEL,delArgs(302,...APPROVED),['stream_collaborator'],{
    wrapPg:renamed(()=>pg.query("UPDATE stream_collaborator SET raw_name='Toto (corrected)' WHERE id=$1",[id(302)])),
    wrapD1:renamed(()=>d1.prepare("UPDATE public__stream_collaborator SET raw_name='Toto (corrected)' WHERE id=?").bind(id(302)).run())});
   assert.equal(raced.refused.rule,'changed-since-inspect');assert.equal(await d1.prepare('SELECT count(*) n FROM public__stream_collaborator').first('n'),2);
   await seedChips();hooks.after=sql=>{if(sql==='batch')throw Error('lost acknowledgement');};
   const lost=await viaD1(DEL,delArgs(301,...APPROVED));hooks.after=null;
   assert.equal(result(lost).status,'unknown');assert.match(lost.error,/outcome is unknown/);
   assert.equal(meters.queries.filter(q=>/DELETE FROM public__stream_collaborator/.test(q)).length,1,'never retried');
   const invalid=await viaD1(DEL,delArgs(301,'--apply'));assert.match(invalid.error,/collaborator-delete argument/);assert.equal(meters.calls,0);
  });
  await t.test('single-change D1 stores: a receipt whose rows and write counts disagree is unknown, sent once, never "nothing was written"',async st=>{
   // Both receipts below follow a committed change. An empty RETURNING list is
   // "nothing changed" only when the write counts are zero too; rows that no
   // recorded write produced prove nothing either.
   const rowsLost=(value,sql)=>{if(sql==='batch')for(const v of value)v.results=[];return value;};
   const writesLost=(value,sql)=>{if(sql==='batch')for(const v of value)v.meta={...v.meta,rows_written:0,changes:0};return value;};
   // Review round 1 on #1385: each counter is checked on its own. The row came
   // back, but one counter says nothing was written: the receipt contradicts itself.
   const changesZero=(value,sql)=>{if(sql==='batch')for(const v of value)if(v.results?.length)v.meta={...v.meta,changes:0};return value;};
   const writtenZero=(value,sql)=>{if(sql==='batch')for(const v of value)if(v.results?.length)v.meta={...v.meta,rows_written:0};return value;};
   const seedControl=async()=>{await reset();await put('external_live_control',[{id:true,enabled:false,twitch_day:'2026-09-30',twitch_requests:0}]);};
   const cases=[
    [LIVE,['--enable','--apply'],seedControl,/UPDATE public__external_live_control/,/^Inspect before another command: tsukimi-worker external-live-control$/,
     async()=>assert.equal(await d1.prepare('SELECT enabled n FROM public__external_live_control').first('n'),1,'the toggle committed')],
    [END,endArgs(GHOST,'--apply'),seedGhosts,/UPDATE public__stream SET/,/^Do not repeat it blindly; inspect first: tsukimi-worker end-and-hide-stream --video-id 0WpgGp7UpW8$/,async()=>{
     assert.deepEqual(await d1.prepare('SELECT status,is_hidden,hidden_reason FROM public__stream WHERE id=?').bind(id(101)).first(),{status:'ended',is_hidden:1,hidden_reason:'upstream_gone'},'the repair committed');
     assert.equal(await d1.prepare('SELECT count(*) n FROM public__stream_status_history').first('n'),1);}],
    [DEL,delArgs(301,...APPROVED),seedChips,/DELETE FROM public__stream_collaborator/,new RegExp('^Inspect before another command: tsukimi-worker collaborator-delete --collaborator-id '+id(301)+' --reason '),
     async()=>assert.equal(await d1.prepare('SELECT count(*) n FROM public__stream_collaborator WHERE id=?').bind(id(301)).first('n'),0,'the delete committed')],
   ];
   for(const mutate of [rowsLost,writesLost,changesZero,writtenZero])for(const [cmd,args,seed,change,next,committed] of cases)await st.test(cmd+': '+mutate.name,async()=>{
    await seed();hooks.mutate=mutate;const out=await viaD1(cmd,args);hooks.mutate=null;
    await committed();
    const line=result(out);
    assert.equal(line.status,'unknown');assert.equal(line.refused,undefined);
    assert.match(out.error,/outcome is unknown and nothing was retried/);assert.match(line.next,next);
    assert.equal(meters.queries.filter(q=>change.test(q)).length,1,'sent once, never retried');
   });
  });
  t.diagnostic(JSON.stringify({case:'operator-repairs',postgresCalls:'oracle only',nativePostgresCalls:0}));
 }finally{await h.dispose();}
});
