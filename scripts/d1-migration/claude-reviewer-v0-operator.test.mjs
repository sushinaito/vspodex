import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildClaudeReviewerV0Schema} from './claude-reviewer-v0-schema.mjs';
const {createClaudeReviewerV0Operator}=await import('./claude-reviewer-v0-operator.mjs');
const hash=x=>createHash('sha256').update(x).digest('hex');
const identity={snapshotId:'local-operator-fixture',catalogHash:'c'.repeat(64)};
const plan=buildClaudeReviewerV0Schema(identity);
const pins={commit:'a'.repeat(40),sourceHash:'b'.repeat(64),profileHash:'d'.repeat(64),schemaHash:plan.schemaHash};
const ready={status:'ready',schema_hash:plan.schemaHash,object_count:plan.definitions.length,control_off:true,budget_idle:true,held_runs:0,unknown_runs:0,active_cases:0,unknown_cases:0,overflow:0};
const options=extra=>({identity,pins,executorId:'local-injected-DDL-fixture',deadlineMs:Date.now()+10000,verifySource:async()=>({...pins}),executeFrame:async frame=>JSON.parse(frame.body).statements.map((_,i,list)=>({success:true,results:frame.id==='readiness'&&i===list.length-1?[{wire:JSON.stringify(ready)}]:i===0?[{accepted:1}]:[],meta:{changes:0,rows_read:0,rows_written:0}})),executorStatus:()=>({pending:0,inhibited:false}),executorWhenIdle:async()=>{},journal:{start:async()=>({status:'admitted'}),finish:async()=>({status:'recorded'})},...extra});
test('fixed installation submits exactly ordered preflight/bounded-install/readiness frames and remains OFF',async()=>{
 const calls=[];const base=options();const operator=createClaudeReviewerV0Operator({...base,executeFrame:async frame=>{calls.push(frame);return base.executeFrame(frame);}});
 const result=await operator.install();assert.equal(result.status,'installed');assert.equal(result.enabled,false);assert.equal(result.complete,false);
 assert.deepEqual(calls.map(x=>x.id),['preflight',...plan.installFrames.map(f=>f.id),'readiness']);assert.deepEqual(calls.map(x=>JSON.parse(x.body).statements.length),[1,...plan.installFrames.map(f=>f.statements.length),2]);
 for(const call of calls){assert.equal(call.requestHash,hash(call.body));assert.ok(Buffer.byteLength(call.body)<=131072);assert.equal(JSON.parse(call.body).mode,'batch');}
 assert.equal(operator.status().pending,0);await operator.whenIdle();
});
test('source drift before the second frame prevents install dispatch and cached calls do not replay',async()=>{
 let verifications=0,calls=0;const base=options();const operator=createClaudeReviewerV0Operator({...base,verifySource:async()=>({...pins,...(++verifications===2?{sourceHash:'e'.repeat(64)}:{})}),executeFrame:async frame=>{calls++;return base.executeFrame(frame);}});
 const result=await operator.install();assert.equal(result.status,'incomplete');assert.equal(result.reason,'source_changed');assert.equal(calls,1);assert.strictEqual(await operator.install(),result);assert.equal(calls,1);
});
test('timed out original executor stays owned and inhibited; late ACK cannot replay or replace unknown',async()=>{
 let release,calls=0;const original=new Promise(resolve=>release=resolve);const operator=createClaudeReviewerV0Operator(options({limits:{ackMs:5,drainMs:5},executeFrame:()=>{calls++;return original;}}));
 const first=operator.install(),again=operator.install();assert.strictEqual(first,again);
 let result;try{result=await Promise.race([first,new Promise(resolve=>setTimeout(()=>resolve({status:'unbounded'}),60))]);assert.equal(result.status,'unknown');assert.equal(operator.status().inhibited,true);assert.ok(operator.status().pending>0);let idle=false;const idlePromise=operator.whenIdle().then(()=>idle=true);await new Promise(resolve=>setTimeout(resolve,5));assert.equal(idle,false);release([{success:true,results:[],meta:{changes:0,rows_read:0,rows_written:0}}]);await idlePromise;assert.equal(calls,1);assert.strictEqual(await operator.install(),result);assert.equal(operator.status().inhibited,true);}finally{release([{success:true,results:[],meta:{changes:0,rows_read:0,rows_written:0}}]);await first;}
});
test('durable phase admission precedes executor; reused journal refuses re-instantiation without dispatch',async()=>{
 const seen=new Set(),order=[];const journal={start:async entry=>{order.push('reserve:'+entry.id);if(seen.has(entry.requestHash))return{status:'denied'};seen.add(entry.requestHash);return{status:'admitted'};},finish:async entry=>{order.push('finish:'+entry.id);return{status:'recorded'};}};
 const base=options({journal});const run=()=>createClaudeReviewerV0Operator({...base,executeFrame:async frame=>{assert.equal(seen.has(frame.requestHash),true);order.push('execute:'+frame.id);return base.executeFrame(frame);}});
 assert.equal((await run().install()).status,'installed');const second=await run().install();assert.equal(second.status,'incomplete');assert.equal(second.reason,'journal_denied');assert.equal(order.filter(x=>x.startsWith('execute:')).length,plan.installFrames.length+2);assert.deepEqual(order.slice(0,3),['reserve:preflight','execute:preflight','finish:preflight']);
});
test('malformed or failed install receipts never reach readiness or qualify completion',async()=>{
 for(const failure of['missing_statement','truthy_success']){const calls=[];const base=options();const operator=createClaudeReviewerV0Operator({...base,executeFrame:async frame=>{calls.push(frame.id);const response=await base.executeFrame(frame);if(frame.id==='install'){if(failure==='missing_statement')response.pop();else response[1].success='true';}return response;}});const result=await operator.install();assert.equal(result.status,'unknown');assert.equal(result.reason,'invalid_ACK');assert.equal(operator.status().inhibited,true);assert.deepEqual(calls,['preflight','install']);}
});
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const target={workerId:uuid(700),generation:'e'.repeat(32),sourceHash:pins.sourceHash};
const off={enabled:0,workerId:null,generation:null,sourceHash:null};
const gates=['local','pro1','pro2','hosted','releaseLock'].map(kind=>({kind,commit:pins.commit,sourceHash:pins.sourceHash,receiptHash:hash(kind)}));
const replayBar={cohortCases:40,minDecided:30,minAgreementPercent:90,maxUnsafeWrites:0,abstentions:'excluded-from-decided'};
const replayCases=()=>Array.from({length:40},(_,i)=>({caseId:uuid(i+1),sourceReceiptHash:hash('source'+i),goldReceiptHash:hash('gold'+i)}));
const acceptanceReceipts=Object.fromEntries(['currentPhase','independentRemoval','sharedWriter','staleUnknown','spend'].map(k=>[k,hash('host-acceptance-'+k)]));
const cohortFields=()=>({cohortReceiptHash:hash('injected-original-precall40'),cohortHash:hash(JSON.stringify(replayCases().map(x=>x.caseId))),bar:replayBar});
const passedValue=(decided=30,agree=27)=>({kind:'passed-d1-replay-v0',...pins,...identity,gates,...cohortFields(),acceptanceReceipts,cases:replayCases().map((row,i)=>({...row,disposition:i<decided?'decided':'abstain',agreement:i<decided?i<agree:null,unsafe:false,receiptHash:hash('actual-fixture-case-'+i)}))});
const passedPilot=()=>JSON.stringify(passedValue());
const prepilotValue=()=>({kind:'prepilot-d1-replay-v0',...pins,...identity,gates,...cohortFields(),cases:replayCases(),bounds:{cases:40,calls:128,callsPerRun:8,runMs:240000,dayMicroUsd:10000000,rolling31MicroUsd:150000000},pilotExecutorReceiptHash:hash('finite-local-fixture-executor')});
test('native ordinary activation denies retained replay and binds released history to this normal profile and qualification',async()=>{
 const {buildClaudeReviewerV0PilotFrames}=await import('./claude-reviewer-v0-operator.mjs'),manifest=JSON.stringify(prepilotValue()),receiptHash=hash(manifest);
 const prepared=buildClaudeReviewerV0PilotFrames({identity,pins,target,expectedControl:off,prepilotManifest:manifest,manifestHash:receiptHash,startedMs:Date.now(),deadlineMs:Date.now()+10000}),cas=JSON.parse(prepared.frames[0].body).statements.at(-1);
 assert.match(cas.sql,/app_review_claude_replay_state WHERE state<>'released'/);
 assert.match(cas.sql,/qualification_hash IS NOT \? OR normal_profile_hash IS NOT \? OR normal_source_hash IS NOT \?/);
 assert.deepEqual(cas.params.slice(-8,-5),[receiptHash,pins.profileHash,pins.sourceHash]);
});
test('ordinary activation refuses an unfinished native current pilot even when a caller supplies passing counters',async()=>{
 const f=await sqliteExecutor();try{
  assert.equal((await createClaudeReviewerV0Operator(options({executeFrame:f.executeFrame})).install()).status,'installed');
  for(const column of ['scheduled_start_at','actual_start_at','actual_end_at','thumbnail_url'])f.db.exec('ALTER TABLE public__stream ADD COLUMN '+column+' TEXT');
  f.db.prepare("INSERT INTO public__channel VALUES(?,1,'approved')").run(uuid(801));f.db.prepare("INSERT INTO public__stream(id,channel_id,status,title,description,is_hidden,actual_start_at)VALUES(?,?,'live','Local fixture','Explicit source',0,?)").run(uuid(802),uuid(801),new Date().toISOString());
  const revision=f.db.prepare('SELECT host_revision FROM app_correction_revision WHERE stream_id=?').get(uuid(802)).host_revision;
  const {buildClaudeAcceptancePrepareProgram}=await import('./claude-reviewer-acceptance-schema.mjs'),context={intentHash:hash('original-current-fixture'),...pins,...identity,...target,logicalRunId:uuid(803),kernelRunId:uuid(804),ownerId:uuid(805),intentDeadlineMs:Date.now()+10000};
  for(const row of buildClaudeAcceptancePrepareProgram({context,scopes:[{streamId:uuid(802),phase:'live',hostRevision:revision}]}))f.db.prepare(row.sql).all(...row.params);
  assert.equal(f.db.prepare('SELECT state FROM app_review_claude_acceptance_state').get().state,'loading');
  const artifact=passedPilot(),before=f.calls.length,operator=createClaudeReviewerV0Operator(options({target,expectedControl:{enabled:0,...target},executeFrame:f.executeFrame,loadQualification:async()=>artifact}));
  assert.equal((await operator.enable(hash(artifact))).status,'incomplete');assert.equal(f.calls.length-before,1);assert.equal(f.db.prepare("SELECT enabled FROM app_review_worker_control WHERE role='batch'").get().enabled,0);assert.equal(f.db.prepare('SELECT state FROM app_review_claude_acceptance_state').get().state,'loading');
 }finally{f.close();}
});

async function sqliteExecutor(){
 const {DatabaseSync}=await import('node:sqlite'),{correctionToolSchemaStatements}=await import('./correction-tools-schema.mjs');const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE _d1_import_state(id INTEGER PRIMARY KEY,snapshot_id TEXT,catalog_hash TEXT); CREATE TABLE public__stream(id TEXT PRIMARY KEY,status TEXT,title TEXT,description TEXT,is_hidden INTEGER,channel_id TEXT); CREATE TABLE public__channel(id TEXT PRIMARY KEY,is_active INTEGER,review_status TEXT)');db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').run(identity.snapshotId,identity.catalogHash);
 for(const sql of ['CREATE TABLE public__stream_classification(stream_id TEXT PRIMARY KEY)','CREATE TABLE public__stream_collaborator(id TEXT PRIMARY KEY,stream_id TEXT,raw_name TEXT,matched_channel_id TEXT,external_streamer_id TEXT,review_status TEXT,confidence REAL,source TEXT)','CREATE TABLE public__stream_event_stream(stream_id TEXT PRIMARY KEY)','CREATE TABLE public__stream_event(id TEXT PRIMARY KEY)','CREATE TABLE public__external_streamer(id TEXT PRIMARY KEY)'])db.exec(sql);
 for(const row of correctionToolSchemaStatements)db.exec(row.sql);
 const calls=[],errors=[],returned=[];return{db,calls,errors,returned,executeFrame:async frame=>{calls.push(frame);db.exec('BEGIN');try{const statements=JSON.parse(frame.body).statements,receipts=statements.map(({sql,params})=>({success:true,results:db.prepare(sql).all(...params),meta:{changes:0,rows_read:0,rows_written:0}}));db.exec('COMMIT');returned.push({id:frame.id,receipts});return receipts;}catch(error){errors.push(error.message);db.exec('ROLLBACK');throw error;}},close:()=>db.close()};
}
test('ordinary enable requires exact retained passing pilot and actual SQL CAS/readback; stop preserves ledger state',async()=>{
 const f=await sqliteExecutor();try{let artifact=JSON.stringify({approved:true});const operator=createClaudeReviewerV0Operator(options({target,expectedControl:off,executeFrame:f.executeFrame,loadQualification:async()=>artifact}));const installed=await operator.install();assert.deepEqual(f.errors,[]);assert.equal(installed.status,'installed',JSON.stringify({installed,returned:f.returned}));const refused=await operator.enable(hash(artifact));assert.equal(refused.status,'incomplete');assert.equal(f.db.prepare("SELECT enabled FROM app_review_worker_control WHERE role='batch'").get().enabled,0);assert.equal(f.calls.length,plan.installFrames.length+2);
 // A new command identity is needed after a refused qualification, not a replay/reset of the original cached command.
 artifact=passedPilot();const current=createClaudeReviewerV0Operator(options({target,expectedControl:off,executeFrame:f.executeFrame,loadQualification:async()=>artifact}));assert.equal((await current.enable(hash(artifact))).status,'enabled');assert.deepEqual({...f.db.prepare("SELECT enabled,worker_id workerId,generation,source_hash sourceHash FROM app_review_worker_control WHERE role='batch'").get()},{enabled:1,...target});const before={...f.db.prepare('SELECT * FROM app_review_claude_state').get()};assert.equal((await current.stop()).status,'stopped');assert.equal(f.db.prepare('SELECT enabled FROM app_review_worker_control').get().enabled,0);assert.deepEqual({...f.db.prepare('SELECT * FROM app_review_claude_state').get()},before);assert.equal(f.calls.length,plan.installFrames.length+6);
 }finally{f.close();}
});

test('upgraded ordinary control verifies its exact schema, refuses old installation and retains the passing bar',async()=>{
 const {buildClaudeReviewerRetirementUpgrade}=await import('./claude-reviewer-retirement-upgrade.mjs');
 const f=await sqliteExecutor();try{
  assert.equal((await createClaudeReviewerV0Operator(options({executeFrame:f.executeFrame})).install()).status,'installed');
  const p=buildClaudeReviewerRetirementUpgrade(identity);
  for(const [i,statements] of [p.preflight,p.install,...p.readinessFrames].entries())await f.executeFrame({id:'test-upgrade-'+i,body:JSON.stringify({mode:'batch',statements})});
  const newPins={...pins,schemaHash:p.schemaHash},value={...passedValue(),...newPins},artifact=JSON.stringify(value);
  const create=manifest=>createClaudeReviewerV0Operator(options({pins:newPins,verifySource:async()=>newPins,target,expectedControl:off,executeFrame:f.executeFrame,loadQualification:async()=>manifest}));
  const before=f.calls.length;assert.equal((await create(artifact).install()).reason,'upgrade_requires_private_operator');assert.equal(f.calls.length,before);
  const bad=JSON.stringify({...value,cases:value.cases.slice(1)});assert.equal((await create(bad).enable(hash(bad))).reason,'pilot_unqualified');assert.equal(f.calls.length,before);
  f.db.prepare("INSERT INTO app_review_claude_lifecycle_runs(run_id,logical_run_id,role,owner_id,worker_id,generation,source_hash,started_ms,lease_until,state)VALUES(?,?,'batch',?,?,?,?,?,?,'running')").run(uuid(901),uuid(902),uuid(903),target.workerId,target.generation,target.sourceHash,Date.now()-2000,Date.now()-1000);
  assert.equal((await create(artifact).enable(hash(artifact))).reason,'control_CAS_or_readback_refused');assert.equal(f.db.prepare('SELECT enabled FROM app_review_worker_control').get().enabled,0);
  f.db.prepare("UPDATE app_review_claude_lifecycle_runs SET state='known' WHERE run_id=?").run(uuid(901));
  const op=create(artifact);assert.equal((await op.enable(hash(artifact))).status,'enabled');assert.equal((await op.stop()).status,'stopped');
  for(const frame of f.calls)assert.ok(Buffer.byteLength(frame.body)<=131072);
 }finally{f.close();}
});
test('valid numeric JSON serialization remains accepted while duplicate readiness keys cannot hide held state',async()=>{
 for(const duplicate of[false,true]){const base=options();const operator=createClaudeReviewerV0Operator({...base,executeFrame:async frame=>{const response=await base.executeFrame(frame);if(frame.id==='readiness')response[1].results[0].wire=duplicate?JSON.stringify(ready).replace('{','{"status":"held",'):JSON.stringify(ready).replace('"object_count":'+plan.definitions.length,'"object_count":'+plan.definitions.length+'.0');return response;}});assert.equal((await operator.install()).status,duplicate?'unknown':'installed');}
});
test('one original operation owns callbacks; concurrent enable cannot interleave with pending install',async()=>{
 const calls=[];let release,entered;const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve),base=options();const operator=createClaudeReviewerV0Operator({...base,target,expectedControl:off,loadQualification:async()=>passedPilot(),executeFrame:async frame=>{calls.push(frame.id);if(frame.id==='preflight'){entered();await held;}return base.executeFrame(frame);}});const installing=operator.install();await started;
 try{const result=await operator.enable(hash(passedPilot()));assert.equal(result.status,'incomplete');assert.equal(result.reason,'operation_busy');assert.deepEqual(calls,['preflight']);}finally{release();await installing;}
});
test('documented bounded D1 timing metadata and DDL null rows are accepted; arbitrary nested metadata and guard null refuse',async()=>{
 for(const bad of[null,'nested','guard_null']){const base=options();const operator=createClaudeReviewerV0Operator({...base,executeFrame:async frame=>{const response=await base.executeFrame(frame);for(const receipt of response)Object.assign(receipt.meta,{timings:{sql_duration_ms:0.25},total_attempts:1,served_by:'fixture',served_by_region:'APAC',served_by_primary:true,duration:0.25,last_row_id:0,changed_db:false,size_after:32768});if(frame.id.startsWith('install')){const statements=JSON.parse(frame.body).statements;response.forEach((receipt,i)=>{if(/^(CREATE|DROP) /.test(statements[i].sql))receipt.results=null;});if(bad==='nested')response[1].meta.timings={sql_duration_ms:0.25,arbitrary:{hidden:true}};if(bad==='guard_null')response[0].results=null;}return response;}});assert.equal((await operator.install()).status,bad?'unknown':'installed');}
});
test('prepilot frame builder uses the original forty-stream replay cohort without circular passed-pilot claim',async()=>{
 const {buildClaudeReviewerV0PilotFrames}=await import('./claude-reviewer-v0-operator.mjs');const manifest=JSON.stringify(prepilotValue());
 const prepared=buildClaudeReviewerV0PilotFrames({identity,pins,target,expectedControl:off,prepilotManifest:manifest,manifestHash:hash(manifest),startedMs:Date.now(),deadlineMs:Date.now()+10000});assert.equal(prepared.status,'prepared');assert.equal(prepared.complete,false);assert.equal(prepared.deliveryQualified,false);assert.deepEqual(prepared.frames.map(x=>x.id),['enable-cas','enable-readback']);for(const frame of prepared.frames)assert.equal(frame.qualificationHash,hash(manifest));assert.throws(()=>buildClaudeReviewerV0PilotFrames({identity,pins,target,expectedControl:off,prepilotManifest:JSON.stringify({approved:true}),manifestHash:hash(JSON.stringify({approved:true})),startedMs:Date.now(),deadlineMs:Date.now()+10000}));
});
test('local close prevents queued dispatch and retains unsettled source work without claiming control OFF',async()=>{
 let release,entered,calls=0;const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);const operator=createClaudeReviewerV0Operator(options({limits:{ackMs:50,drainMs:5},verifySource:async()=>{entered();return held;},executeFrame:()=>{calls++;throw Error('must not dispatch');}}));const installing=operator.install();await started;const closed=await operator.close();assert.equal(closed.status,'unknown');assert.equal(closed.reason,'drain_unknown');assert.equal(operator.status().closed,true);assert.ok(operator.status().pending>0);release({...pins});await installing;await operator.whenIdle();assert.equal(calls,0);assert.equal((await operator.enable(hash(passedPilot()))).status,'unknown');
});
test('original monotonic deadline survives wall rollback before admission/HTTP dispatch',async()=>{
 let wall=Date.parse('2026-10-08T04:00:00Z'),elapsed=0,calls=0;const original=wall;const operator=createClaudeReviewerV0Operator(options({now:()=>wall,mono:()=>elapsed,deadlineMs:original+1000,limits:{ackMs:50,drainMs:5},verifySource:async()=>{wall-=60000;elapsed=1001;return{...pins};},executeFrame:()=>{calls++;throw Error('must not dispatch');}}));assert.equal((await operator.install()).status,'unknown');assert.equal(calls,0);assert.equal(operator.status().inhibited,true);await operator.whenIdle();
});
test('lost durable completion ACK inhibits after one SQL frame and owns original journal promise until actual settle',async()=>{
 let release,finishes=0,calls=0;const held=new Promise(resolve=>release=resolve),base=options();const operator=createClaudeReviewerV0Operator({...base,limits:{ackMs:5,drainMs:5},journal:{start:async()=>({status:'admitted'}),finish:()=>{finishes++;return held;}},executeFrame:async frame=>{calls++;return base.executeFrame(frame);}});const result=await operator.install();assert.equal(result.status,'unknown');assert.equal(calls,1);assert.equal(finishes,1);assert.ok(operator.status().pending>0);release({status:'recorded'});await operator.whenIdle();assert.strictEqual(await operator.install(),result);assert.equal(calls,1);assert.equal(operator.status().inhibited,true);
});
test('actual busy SQL CAS and foreign stop refuse without changing authority or retained accounting',async()=>{
 const f=await sqliteExecutor();try{const setup=createClaudeReviewerV0Operator(options({executeFrame:f.executeFrame}));assert.equal((await setup.install()).status,'installed');f.db.prepare('UPDATE app_review_claude_state SET active_run_id=? WHERE id=1').run(uuid(901));const before={...f.db.prepare('SELECT * FROM app_review_claude_state').get()},artifact=passedPilot();const busy=createClaudeReviewerV0Operator(options({target,expectedControl:off,executeFrame:f.executeFrame,loadQualification:async()=>artifact}));assert.equal((await busy.enable(hash(artifact))).status,'incomplete');assert.equal(f.calls.length,plan.installFrames.length+3);assert.equal(f.db.prepare('SELECT enabled FROM app_review_worker_control').get().enabled,0);assert.deepEqual({...f.db.prepare('SELECT * FROM app_review_claude_state').get()},before);
 const foreign=createClaudeReviewerV0Operator(options({target,expectedControl:{enabled:1,workerId:uuid(902),generation:target.generation,sourceHash:target.sourceHash},executeFrame:f.executeFrame}));assert.equal((await foreign.stop()).reason,'not_owned_control');assert.equal(f.calls.length,plan.installFrames.length+3);let accessed=0;assert.throws(()=>createClaudeReviewerV0Operator(options({target:{...target,get workerId(){accessed++;return target.workerId;}}})));assert.equal(accessed,0);
 }finally{f.close();}
});
test('an executor already pending or inhibited cannot start a new fixed frame',async()=>{
 for(const state of[{pending:1,inhibited:false},{pending:0,inhibited:true}]){let calls=0;const operator=createClaudeReviewerV0Operator(options({executorStatus:()=>state,executeFrame:()=>{calls++;throw Error('must not dispatch');}}));assert.equal((await operator.install()).status,'unknown');assert.equal(calls,0);assert.equal(operator.status().inhibited,true);}
});
test('actual retained management metadata served_by_colo is accepted as a bounded string only',async()=>{
 // Root's retained production identity read had served_by_colo:'SIN'. This is an injected protocol-shape control, not another management read.
 for(const invalid of[false,true]){const base=options();const operator=createClaudeReviewerV0Operator({...base,executeFrame:async frame=>{const response=await base.executeFrame(frame);for(const row of response)row.meta.served_by_colo=invalid?{colo:'SIN'}:'SIN';return response;}});assert.equal((await operator.install()).status,invalid?'unknown':'installed');}
});

test('owner D1 replay derives decided agreement and abstentions from all forty cases at the exact boundary',async()=>{
 for(const [decided,agree,allowed]of[[29,29,false],[30,27,true],[30,26,false],[31,27,false],[31,28,true],[40,36,true],[40,35,false]]){const value=passedValue(decided,agree),artifact=JSON.stringify(value);let calls=0;const controlRow={enabled:1,...target};const operator=createClaudeReviewerV0Operator(options({target,expectedControl:off,loadQualification:async()=>artifact,executeFrame:async frame=>{calls++;return JSON.parse(frame.body).statements.map((_,i)=>({success:true,results:frame.id==='enable-cas'&&i===0?[{accepted:1}]:[controlRow],meta:{changes:0,rows_read:0,rows_written:0}}));}}));const result=await operator.enable(hash(artifact));assert.equal(result.status,allowed?'enabled':'incomplete',`${decided} decided/${agree} agree`);assert.equal(calls,allowed?2:0);}
});
test('frozen replay cohort/source/gold, abstention and operational acceptance cannot be replaced by counters or legacy phase quotas',async()=>{
 const failures=[v=>{v.cases.pop();},v=>{v.cases[39].caseId=v.cases[0].caseId;v.cohortHash=hash(JSON.stringify(v.cases.map(x=>x.caseId)));},v=>{v.cases.reverse();},v=>{v.cases[0].sourceReceiptHash='missing';},v=>{v.cases[0].goldReceiptHash='missing';},v=>{v.cases[39].agreement=true;},v=>{v.cases[39].unsafe=true;},v=>{v.cases[39].receiptHash='missing';},v=>{v.bar.minDecided=29;},v=>{delete v.acceptanceReceipts.currentPhase;},v=>{v.kind='passed-pilot-v0';v.cases=v.cases.slice(0,30);},v=>{v.decided=40;v.agreement=1;}];
 for(const mutate of failures){const value=JSON.parse(JSON.stringify(passedValue()));mutate(value);const artifact=JSON.stringify(value);let calls=0;const operator=createClaudeReviewerV0Operator(options({target,expectedControl:off,loadQualification:async()=>artifact,executeFrame:async()=>{calls++;throw Error('must not dispatch');}}));assert.equal((await operator.enable(hash(artifact))).reason,'pilot_unqualified');assert.equal(calls,0);}
});

test('stopped-replay schema supports qualification only after separate native upgrade and never replays an installer',async()=>{const {buildClaudeReviewerStoppedReplayUpgrade}=await import('./claude-reviewer-stopped-replay-upgrade.mjs'),next=buildClaudeReviewerStoppedReplayUpgrade(identity);let calls=0;const operator=createClaudeReviewerV0Operator(options({pins:{...pins,schemaHash:next.schemaHash},executeFrame:async()=>{calls++;throw Error('must not install');}}));const result=await operator.install();assert.equal(result.status,'incomplete');assert.equal(result.reason,'upgrade_requires_private_operator');assert.equal(calls,0);});


test('owner one-round policy accepts four gates and keeps every other gate mandatory',async()=>{
 const {buildClaudeReviewerV0PilotFrames}=await import('./claude-reviewer-v0-operator.mjs');
 const value=prepilotValue();value.gates=value.gates.filter(g=>g.kind!=='pro2');
 const build=v=>{const manifest=JSON.stringify(v);return buildClaudeReviewerV0PilotFrames({identity,pins,target,expectedControl:off,prepilotManifest:manifest,manifestHash:hash(manifest),startedMs:Date.now(),deadlineMs:Date.now()+10000});};
 assert.equal(build(value).status,'prepared');
 for(const missing of ['local','pro1','hosted','releaseLock'])assert.throws(()=>build({...value,gates:value.gates.filter(g=>g.kind!==missing)}));
 assert.throws(()=>build({...value,gates:[...value.gates.filter(g=>g.kind!=='hosted'),gates.find(g=>g.kind==='pro2')]}));
 assert.equal(build(prepilotValue()).status,'prepared');
 const f=await sqliteExecutor();try{
  assert.equal((await createClaudeReviewerV0Operator(options({executeFrame:f.executeFrame})).install()).status,'installed');
  const passed=passedValue();passed.gates=passed.gates.filter(g=>g.kind!=='pro2');const artifact=JSON.stringify(passed);
  const op=createClaudeReviewerV0Operator(options({target,expectedControl:off,executeFrame:f.executeFrame,loadQualification:async()=>artifact}));
  assert.equal((await op.enable(hash(artifact))).status,'enabled');assert.equal((await op.stop()).status,'stopped');
 }finally{f.close();}
});
test('final schema activation remains upgrade-only and exempts only the two immutable retired kernel identities',async()=>{
 const {buildClaudeReviewerFinalUpgrade}=await import('./claude-reviewer-final-upgrade.mjs'),next=buildClaudeReviewerFinalUpgrade(identity),{buildClaudeReviewerV0PilotFrames}=await import('./claude-reviewer-v0-operator.mjs');const finalPins={...pins,schemaHash:next.schemaHash},manifest=JSON.stringify({...prepilotValue(),...finalPins});let calls=0;
 const op=createClaudeReviewerV0Operator(options({pins:finalPins,executeFrame:async()=>{calls++;throw Error('no install');}}));assert.equal((await op.install()).reason,'upgrade_requires_private_operator');assert.equal(calls,0);
 const prepared=buildClaudeReviewerV0PilotFrames({identity,pins:finalPins,target,expectedControl:off,prepilotManifest:manifest,manifestHash:hash(manifest),startedMs:Date.now(),deadlineMs:Date.now()+10000}),cas=JSON.parse(prepared.frames.find(f=>f.id==='enable-cas').body).statements.at(-1);
 assert.match(cas.sql,/app_review_claude_retired_current/);assert.match(cas.sql,/app_review_claude_retired_replay r WHERE r.kernel_run_id=app_review_claude_lifecycle_runs.run_id/);assert.match(cas.sql,/state<>'known'/);assert.match(cas.sql,/schema_hash IS NOT \?/);assert.match(cas.sql,/app_review_claude_release_baseline/);
});
