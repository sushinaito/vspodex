// backfill-external-streams: native D1 port against the frozen PostgreSQL command.
//
// Failure modes fixed before implementation:
//  - under D1 the watch-page refresh exists only as demand on the permanent
//    external-live queue (the daemon's drain does the provider work under its
//    own reservations); without EXTERNAL_LIVE_PAGES_ENABLED=1 the native
//    command must refuse before any I/O instead of attempting the
//    PostgreSQL-only direct fetch per identity;
//  - the selection (approved, supported platform, a checkable slot, --id) and
//    its order, the pacing and the progress/summary output match the source,
//    and the queue ends in the same state as PostgreSQL's;
//  - an unacknowledged queue write is reported for that identity and never
//    retried;
//  - the native path never touches PostgreSQL; without a store the original
//    PostgreSQL command still runs unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHarness,assertFrozen,id,catalog,root,stampMs} from './worker-commands-harness.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';

assertFrozen({'backfill-external-streams':'ac3784302acd6f15aede32edd316c97f89c16fd9e53eba40ce3823e652ed132b'});
const tables=['channel','stream','external_streamer','external_stream','stream_collaborator','external_live_control','external_streamer_live_state','external_refresh_viewer_budget','youtube_live_refresh_budget','external_twitch_archive_budget'];
const ARGV=['node','worker','backfill-external-streams'];
const NOW=Date.parse('2026-09-29T06:00:00.000Z');
const signatures={external_live_accounts:'uuid',external_live_start_window_until:'uuid',reserve_external_twitch:'integer,boolean,boolean',request_external_live:'uuid,text',request_external_live_event:'uuid,text',external_live_signal:'',external_live_preserve_archive:'',reserve_external_refresh:'text,integer,boolean'};

test('backfill-external-streams native command matches the frozen PostgreSQL command',async t=>{
 const savedArgv=process.argv,savedExit=process.exitCode,savedFlag=process.env.EXTERNAL_LIVE_PAGES_ENABLED;
 const h=await createHarness({name:'worker-backfill-external',tables,nowMs:NOW,extraSchema:workerCommandsSchemaStatements,
  prelude:async pg=>{
   const pinned=sql=>sql.replaceAll('now()',"TIMESTAMPTZ '"+stampMs(NOW)+"'").replaceAll('current_date',"DATE '2026-09-29'");
   const definitions={};
   for(const filename of ['0080_external_live_destinations.sql','0083_external_live_pending_archives.sql','0084_external_refresh_viewer_budget.sql','0085_external_live_interest.sql','0101_external_live_start_window.sql','0102_external_twitch_budget.sql']){
    const text=readFileSync(root+'packages/db/migrations/'+filename,'utf8');
    for(const name of Object.keys(signatures)){const found=text.match(new RegExp('CREATE OR REPLACE FUNCTION public\\.'+name+'\\([\\s\\S]*?\\$fn\\$;'));if(found)definitions[name]=found[0];}
   }
   for(const [name,signature] of Object.entries(signatures)){
    assert.ok(definitions[name],'source definition '+name);await pg.exec(definitions[name]);
    assert.equal((await pg.query(`SELECT md5(pg_get_functiondef('public.${name}(${signature})'::regprocedure)) AS hash`)).rows[0].hash,catalog.functions.find(x=>x.name===name).definitionMd5,name);
    await pg.exec(pinned(definitions[name]));
   }
   for(const table of catalog.tables.filter(t=>tables.includes(t.name)))for(const trigger of table.triggers.filter(x=>['external_live_identity_signal','external_live_collaborator_signal','external_live_host_signal','external_live_preserve_archive'].includes(x.name)))await pg.exec(pinned(trigger.definition));
  },entry:`
  export {createD1ExternalBackfillStore} from './apps/worker/src/lib/commands/d1-external-backfill.ts';
  export {runBackfillExternalStreams as run} from './apps/worker/src/cli/backfill-external-streams.ts';
  export {runBackfillExternalStreams as original} from 'source:backfill-external-streams';`});
 const {r,f,d1,pg,put,meter,meters,hooks,source,drain}=h;
 const signal=()=>new AbortController().signal;
 const store=()=>r.createD1ExternalBackfillStore(h.binding);
 const original=async(...flags)=>{process.argv=[...ARGV,...flags];await source(()=>r.original({signal:signal()}));return drain();};
 const native=async(...flags)=>{process.argv=[...ARGV,...flags];f.pgCalls=0;await r.run({signal:signal(),store:store()});assert.equal(f.pgCalls,0,'native path must not reach PostgreSQL');return drain();};
 const queue=async()=>{
  const columns=catalog.tables.find(t=>t.name==='external_streamer_live_state').columns;
  const target=(await d1.prepare('SELECT '+columns.map(c=>c.name==='revision'?'CAST(revision AS TEXT) AS revision':'"'+c.name+'"').join(',')+' FROM public__external_streamer_live_state ORDER BY external_streamer_id,platform').all()).results;
  const source=(await pg.query('SELECT '+columns.map(c=>c.type.startsWith('timestamp')?`to_char("${c.name}" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${c.name}"`:c.name==='revision'?'revision::text AS revision':'"'+c.name+'"').join(',')+' FROM external_streamer_live_state ORDER BY external_streamer_id,platform')).rows;
  const shape=rows=>rows.map(row=>({...row,archive_pending:!!row.archive_pending&&row.archive_pending!=='f',pending_archives:typeof row.pending_archives==='string'?JSON.parse(row.pending_archives):row.pending_archives}));
  assert.deepEqual(shape(target),shape(source));return target;
 };
 const both=async(...flags)=>{const expected=await original(...flags);meter();const actual=await native(...flags);assert.deepEqual(actual,expected);return {...actual,queue:await queue()};};
 const done=out=>out.logs.find(line=>line[1]==='backfill-external-streams: done')?.[2];
 const COUNTS={created:0,updated:0,already_fresh:0,no_recent_stream:0,unsupported_platform:0,no_channel_id:0,quota_throttled:0,error:0};

 const person=(n,over={})=>({id:id(n),raw_name:'person'+n,display_name:'外部 '+n,platform:n%2?'twitch':'youtube',platform_handle:'person'+n,platform_channel_id:n%3?null:'UC'+String(n).padStart(22,'0'),review_status:'approved',created_at:'2026-09-01T00:00:'+String(n%60).padStart(2,'0')+'.000000Z',updated_at:'2026-09-01T00:00:00.000000Z',...over});
 const seed=async()=>{
  await h.reset();
  await put('external_live_control',[{id:true,enabled:true,twitch_day:'2026-09-29',twitch_requests:0}]);
  await put('external_streamer',[
   ...Array.from({length:30},(_,n)=>person(100+n)),
   person(200,{review_status:'pending'}),
   person(201,{platform:'x',platform_handle:'someone'}),
   person(202,{platform_handle:null,platform_channel_id:null}),
   person(203,{platform:'youtube',platform_handle:null,platform_channel_id:null,secondary_platform:'twitch',secondary_handle:'second203'}),
  ]);
 };
 try{
  process.env.EXTERNAL_LIVE_PAGES_ENABLED='1';
  await t.test('queue demand for every eligible identity: same order, pacing, output and queue state',async()=>{
   await seed();const out=await both();
   assert.deepEqual(out.logs[0],['info','backfill-external-streams: starting',{total:31}]);
   assert.deepEqual(done(out),COUNTS,'queued refreshes are not counted as fetch outcomes, as in the source');
   assert.equal(out.logs.filter(line=>line[1]==='backfill-external-streams: progress').length,1);assert.deepEqual(out.sleeps,Array(30).fill(250));
   assert.ok(out.queue.length>=31,'every eligible identity has queued demand');
   t.diagnostic(JSON.stringify({case:'queue31',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
  });
  await t.test('--id, --id= and --refresh-ended select the same identities; re-runs keep one demand row each',async()=>{
   await seed();const some=await both('--id',id(101),'--id='+id(203),'--refresh-ended','--id',id(200));assert.deepEqual(some.logs[0][2],{total:2});
   const again=await both('--id',id(101));assert.equal(again.queue.length,some.queue.length);
   await assert.rejects(native('--id','not-a-uuid'),/expects uuids/);drain();
  });
  await t.test('without the permanent live queue the native command refuses before any I/O',async()=>{
   await seed();delete process.env.EXTERNAL_LIVE_PAGES_ENABLED;meter();
   try{await assert.rejects(native(),/EXTERNAL_LIVE_PAGES_ENABLED=1/);}finally{process.env.EXTERNAL_LIVE_PAGES_ENABLED='1';}
   assert.equal(meters.calls,0);assert.equal(f.pgCalls,0);drain();
  });
  await t.test('an unacknowledged queue write is reported for that identity only and never retried',async()=>{
   await seed();let writes=0;hooks.after=sql=>{if(sql==='batch'&&++writes===3)throw Error('lost acknowledgement');};
   meter();const out=await native();hooks.after=null;
   assert.deepEqual(out.logs.filter(line=>line[0]==='error').map(line=>[line[1],line[2]]),[['backfill-external-streams: row threw',{error:'lost acknowledgement'}]]);
   assert.equal(done(out).error,1);assert.equal(meters.queries.filter(sql=>/app_external_live_command\(/.test(sql)).length,31,'one write per identity');
  });
  await t.test('thousands of unrelated identities stay out of the read path',async()=>{
   await seed();await put('external_streamer',Array.from({length:3000},(_,n)=>person(5000+n,{review_status:'rejected',raw_name:'rejected'+n,platform_handle:'rejected'+n,platform_channel_id:null})));
   meter();await native('--id',id(101));
   t.diagnostic(JSON.stringify({case:'oneIdAmong3000',calls:meters.calls,rows_read:meters.reads,rows_written:meters.writes,bytes:meters.bytes}));
   assert.ok(meters.reads<300,'one identity read '+meters.reads+' rows beside 3,000 rejected identities');
   const plans=await h.plan('SELECT 1 FROM public__external_streamer INDEXED BY public__external_streamer_review_idx WHERE review_status=? ORDER BY created_at,id','approved');
   assert.ok(plans.some(line=>line.includes('public__external_streamer_review_idx')),JSON.stringify(plans));
  });
  await t.test('without a native store the original PostgreSQL command runs unchanged',async()=>{
   await seed();const expected=await original();process.argv=[...ARGV];meter();await source(()=>r.run({signal:signal()}));assert.deepEqual(drain(),expected);assert.equal(meters.calls,0,'the default path performs no D1 call');
   await assert.rejects(r.run({signal:signal(),store:{}}),/complete external backfill store/);drain();
  });
 }finally{process.argv=savedArgv;process.exitCode=savedExit;if(savedFlag===undefined)delete process.env.EXTERNAL_LIVE_PAGES_ENABLED;else process.env.EXTERNAL_LIVE_PAGES_ENABLED=savedFlag;await h.dispose();}
});
