import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fixtureCurrent,failedFirstAttempt,uuid,sha,authority,identity,usage} from './claude-final-transition-fixture.mjs';
import * as current from './claude-reviewer-acceptance-schema.mjs';
import * as replay from './claude-reviewer-replay-schema.mjs';
import * as retired from './claude-reviewer-retire-current-schema.mjs';
import * as history from './claude-reviewer-pilot-history-schema.mjs';
const nextURL=new URL('./claude-reviewer-final-transition.mjs',import.meta.url),next=existsSync(nextURL)?await import(nextURL):null;
const decode=r=>JSON.parse(r[1].results[0].wire);
async function originalPartial(t){
 const f=await fixtureCurrent({stoppedRecovery:true});try{
  await failedFirstAttempt(f);
  const ca={workerId:uuid(8100),generation:'b'.repeat(32),sourceHash:sha('known current system')};
  assert.equal(decode(await f.run(retired.buildClaudeRetireCurrentProgram({previousContext:f.context,previousProcessNonce:uuid(9),previousSealReceiptHash:'3'.repeat(64),closureReceiptHash:sha('genuine fixture current closure'),newAuthority:ca}))).status,'retired');
  const cc={...f.context,...ca,intentHash:sha('known current intent'),logicalRunId:uuid(8000),kernelRunId:uuid(8001),ownerId:uuid(8002)};
  await f.run(current.buildClaudeAcceptancePrepareProgram({context:cc,scopes:f.scopes}));await f.run(current.buildClaudeAcceptanceSealProgram({context:cc,processNonce:uuid(8003),sealReceiptHash:'8'.repeat(64)}));t.mock.timers.enable({apis:['Date'],now:f.now+240001});
  const cs=f.store({...cc,authority:ca,processNonce:uuid(8003)}),cb=f.budget({authority:ca}),cl=f.life({authority:ca}),r=await cs.selectIntent(),o={logicalRunId:r.logicalRunId,runId:r.kernelRunId,ownerId:r.ownerId,deadlineMs:r.deadlineMs};
  assert.equal(r.status,'ready');assert.equal((await cb.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:ca.sourceHash})).status,'admitted');const claim=await cl.claim(o);assert.equal(claim.status,'claimed');
  for(const c of claim.records)assert.equal((await cl.recordCase(o,{streamId:c.stream_id,phase:c.phase,hostRevision:c.host_revision,outcome:'pending',reason:'fixture current abstention',report:'{"complete":false}'})).status,'recorded');
  assert.equal((await cl.finish(o,{outcome:'known'})).status,'recorded');assert.equal((await cb.endRun({runId:o.logicalRunId,outcome:'known'})).status,'ended');assert.equal((await cs.finish({original:o,outcome:'known'})).status,'closed');await cs.close();await cb.close();await cl.close();
  const mapping=Array.from({length:40},(_,ordinal)=>{const sourceJSON=JSON.stringify({kind:'retained-d1-replay-source-v1',stream_id:uuid(10000+ordinal),channel_id:uuid(2),host_name:'Host',platform:'youtube',platform_video_id:'fixtureId12',source_start_at:new Date(f.now).toISOString(),updated_at:new Date(f.now).toISOString(),description_truncated:false,overlap:[],limitations:['retained_replay_not_original_phase'],retained_status:'ended',original_phase_verified:false,title:'untrusted title',description:'retained description',chat:[],candidates:[]});return{ordinal,caseId:uuid(10000+ordinal),sourceReceiptHash:sha(sourceJSON),goldReceiptHash:sha('gold'+ordinal),logicalRunId:uuid(20000+ordinal),kernelRunId:uuid(30000+ordinal),ownerId:uuid(40000+ordinal),attemptId:uuid(50000+ordinal),sourceJSON};});
  const ra={workerId:uuid(8200),generation:'c'.repeat(32),sourceHash:sha('replay system')},context={cohortHash:sha(JSON.stringify(mapping.map(x=>x.caseId))),manifestHash:'d'.repeat(64),commit:'e'.repeat(40),profileHash:'f'.repeat(64),schemaHash:'1'.repeat(64),...identity,...ra,deadlineMs:f.now+7200000};
  await f.run(retired.buildClaudeReplayPrepareAfterRetirementProgram({context,mapping:mapping.map(({sourceJSON,...x})=>x)}));for(let n=0;n<40;n+=10)await f.run(replay.buildClaudeReplayLoadProgram({context,rows:mapping.slice(n,n+10)}));await f.run(replay.buildClaudeReplaySealProgram({context,processNonce:uuid(8101),sealReceiptHash:'2'.repeat(64)}));
  const rs=f.replayStore({...context,authority:ra,processNonce:uuid(8101)}),rb=f.budget({authority:ra,replayRetention:true,pilotHistoryRetention:true});assert.equal((await rs.selectIntent()).status,'ready');for(let n=0;n<40;n++)assert.equal((await rs.readSource(n)).status,'source');
  for(let n=0;n<5;n++){
   const {sourceJSON,...m}=mapping[n],deadlineMs=f.now+480001,opened=await rb.beginRun({runId:m.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:deadlineMs,sourceHash:ra.sourceHash});assert.equal(opened.status,'admitted');const original={...m,deadlineMs},{caseId,sourceReceiptHash,goldReceiptHash,...input}=original;assert.equal((await rs.admitCase(input)).status,'admitted');
   const requestBody=JSON.stringify({model:'claude-sonnet-5-5',max_tokens:4096,output_config:{effort:'medium'},system:[{type:'text',text:'replay system',cache_control:{type:'ephemeral',ttl:'5m'}}],tools:[],messages:[{role:'user',content:[{type:'text',text:sourceJSON}]}]});
   const reservation=await rb.reserve({attemptId:m.attemptId,runId:m.logicalRunId,kernelRunId:m.kernelRunId,ownerId:m.ownerId,role:'batch',...ra,requestHash:sha(requestBody),requestBytes:Buffer.byteLength(requestBody),imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs});assert.equal(reservation.status,'admitted');
   if(n<4){const settled=await rb.settle(reservation,usage);assert.equal(settled.status,'settled');const proof=JSON.stringify({attemptId:m.attemptId,requestBody,reservation,actualMicroUsd:settled.actualMicroUsd,response:{status:'response',content:[{type:'text',text:'{"status":"pending"}'}],stopReason:'end_turn',usage}});assert.equal((await rs.record(original,proof)).status,'recorded');assert.equal((await rs.finishCase(original,{outcome:'known'})).status,'finished');assert.equal((await rb.endRun({runId:m.logicalRunId,outcome:'known'})).status,'ended');assert.equal((await rs.advance(original)).status,'advanced');}
   else{assert.equal((await rs.stop('provider_accounting')).status,'retained');}
  }
  await rs.close();await rb.close();await f.setClock(context.deadlineMs+1);t.mock.timers.setTime(context.deadlineMs+1);
  const finalAuthority={workerId:uuid(8300),generation:'d'.repeat(32),sourceHash:sha('reviewed final current system')};
  const input={previousContext:context,previousProcessNonce:uuid(8101),previousSealReceiptHash:'2'.repeat(64),previousCurrent:{context:cc,processNonce:uuid(8003),sealReceiptHash:'8'.repeat(64)},closureReceiptHash:sha('genuine stopped replay fixture'),localQualificationHash:sha('actual passing local fixture'),newAuthority:finalAuthority};
  return {...f,input,mapping,finalAuthority};
 }catch(e){await f.close();throw e;}
}
const snapshot=async f=>Object.fromEntries(await Promise.all(['app_review_claude_state','app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs','app_review_claude_replay_state','app_review_claude_replay_cases','app_review_claude_acceptance_state','app_review_claude_acceptance_scopes','app_review_claude_lifecycle_cases','app_review_claude_retired_current'].map(async table=>[table,await f.query('SELECT * FROM '+table)])));
async function upgrade(f){if(next)for(const r of next.claudeReviewerFinalTransitionSchemaStatements)try{await f.run([{...r,params:[]}]);}catch(e){throw Error(r.id+': '+e.message,{cause:e});}}
function transition(f,overrides={}){if(next)return next.buildClaudeFinalTransitionProgram({...f.input,...overrides});return history.buildClaudeReplayToCurrentProgram({previousContext:f.input.previousContext,previousProcessNonce:f.input.previousProcessNonce,previousSealReceiptHash:f.input.previousSealReceiptHash,priorResultReceiptHash:f.input.localQualificationHash,previousCurrent:{...f.input.previousCurrent,priorResultReceiptHash:sha('known current result')},context:{...f.input.previousCurrent.context,...f.finalAuthority,intentHash:sha('next current'),logicalRunId:uuid(9000),kernelRunId:uuid(9001),ownerId:uuid(9002),intentDeadlineMs:f.now+7500000},scopes:f.scopes});}
test('expired partial replay is archived without changing any old run, attempt, kernel, hold or outcome',{timeout:60000},async t=>{
 const f=await originalPartial(t);try{const before=await snapshot(f);assert.equal(before.app_review_claude_replay_state[0].state,'unknown');assert.equal(before.app_review_claude_replay_state[0].next_ordinal,4);assert.equal(before.app_review_claude_state[0].held_micro_usd,8081920);await upgrade(f);
  assert.equal(decode(await f.run(transition(f))).status,'retired');
  const after=await snapshot(f);for(const table of ['app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs','app_review_claude_retired_current'])assert.deepEqual(after[table],before[table]);
  assert.equal(after.app_review_claude_state[0].held_micro_usd,8081920);assert.equal(after.app_review_claude_state[0].active_run_id,null);for(const table of ['app_review_claude_replay_state','app_review_claude_replay_cases','app_review_claude_acceptance_state','app_review_claude_acceptance_scopes','app_review_claude_lifecycle_cases'])assert.deepEqual(after[table],[]);
  const rows=await f.query("SELECT * FROM app_review_claude_pilot_history WHERE retirement_hash=(SELECT retirement_hash FROM app_review_claude_retired_replay) AND kind='replay-case'ORDER BY CAST(row_key AS INTEGER)");assert.equal(rows.length,40);for(let n=0;n<40;n++){const {source_json,record_json,...rest}=before.app_review_claude_replay_cases[n];assert.deepEqual(JSON.parse(rows[n].body_json),rest);assert.equal(rows[n].source_json,source_json);assert.equal(rows[n].record_json,record_json);}
  for(const [kind,table]of [['replay-header','app_review_claude_replay_state'],['current-header','app_review_claude_acceptance_state']]){const [saved]=await f.query("SELECT body_json FROM app_review_claude_pilot_history WHERE retirement_hash=(SELECT retirement_hash FROM app_review_claude_retired_replay)AND kind=?",[kind]);assert.deepEqual(JSON.parse(saved.body_json).state,before[table][0]);}
  for(const key of Object.keys(before.app_review_claude_state[0]).filter(k=>!['last_ms','active_run_id'].includes(k)))assert.equal(after.app_review_claude_state[0][key],before.app_review_claude_state[0][key]);
  assert.equal(decode(await f.run(transition(f))).status,'denied');await assert.rejects(f.query('DELETE FROM app_review_claude_retired_replay'));
  await assert.rejects(f.query("UPDATE app_review_worker_control SET worker_id=?,generation=?,enabled=1",[f.input.previousContext.workerId,f.input.previousContext.generation]));
  await assert.rejects(f.query("UPDATE app_review_claude_attempts SET state='settled',actual_micro_usd=300,usage_json=?,settled_ms=? WHERE attempt_id=?",[JSON.stringify(usage),f.now+7200001,f.mapping[4].attemptId]));
 }finally{await f.close();}
});
test('partial transition refuses wrong identity, unexpired original and busy correction without changing bytes',{timeout:60000},async t=>{
 const f=await originalPartial(t);try{await upgrade(f);const before=await snapshot(f);for(const overrides of [{previousProcessNonce:uuid(88)},{previousSealReceiptHash:sha('wrong')},{newAuthority:{workerId:f.input.previousContext.workerId,generation:f.input.previousContext.generation,sourceHash:f.input.previousContext.sourceHash}},{previousContext:{...f.input.previousContext,catalogHash:sha('wrong import')}}]){assert.equal(decode(await f.run(transition(f,overrides))).status,'denied');assert.deepEqual(await snapshot(f),before);}
  await f.setClock(f.input.previousContext.deadlineMs);assert.equal(decode(await f.run(transition(f))).status,'denied');await f.setClock(f.input.previousContext.deadlineMs+1);await f.query('INSERT INTO app_correction_tool VALUES(1)');assert.equal(decode(await f.run(transition(f))).status,'denied');assert.deepEqual(await snapshot(f),before);
 }finally{await f.close();}
});

test('new current admission excludes only the immutable retired originals, never an unrelated held kernel',{timeout:60000},async t=>{
 const f=await originalPartial(t);try{await upgrade(f);assert.equal(decode(await f.run(transition(f))).status,'retired');
  const context={...f.input.previousCurrent.context,...f.finalAuthority,intentHash:sha('final fresh current'),logicalRunId:uuid(9200),kernelRunId:uuid(9201),ownerId:uuid(9202),intentDeadlineMs:f.now+7500000};
  await f.query("INSERT INTO app_review_claude_lifecycle_runs(run_id,logical_run_id,role,owner_id,worker_id,generation,source_hash,started_ms,lease_until,state)VALUES(?,?,?,?,?,?,?,?,?,?)",[uuid(9900),uuid(9901),'batch',uuid(9902),uuid(9903),'f'.repeat(32),sha('unrelated held work'),f.now,f.now+240000,'unknown']);
  await assert.rejects(f.run(current.buildClaudeAcceptancePrepareProgram({context,scopes:f.scopes})),/prepare_denied/);
  await f.query("UPDATE app_review_claude_lifecycle_runs SET state='known'WHERE run_id=?",[uuid(9900)]);
  assert.equal((await f.run(current.buildClaudeAcceptancePrepareProgram({context,scopes:f.scopes})))[1].results[0].state,'loading');
  await assert.rejects(f.run(current.buildClaudeAcceptanceSealProgram({context,processNonce:f.input.previousProcessNonce,sealReceiptHash:sha('new seal')})),/nonce/);
  await f.run(current.buildClaudeAcceptanceSealProgram({context,processNonce:uuid(9203),sealReceiptHash:sha('new seal')}));
  assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,8081920);
 }finally{await f.close();}
});
const releaseURL=new URL('./claude-reviewer-release-accounting.mjs',import.meta.url),release=existsSync(releaseURL)?await import(releaseURL):null;
async function finalCurrent(f,now=f.input.previousContext.deadlineMs+1){
 const context={...f.input.previousCurrent.context,...f.finalAuthority,intentHash:sha('final accounting current'),logicalRunId:uuid(9300),kernelRunId:uuid(9301),ownerId:uuid(9302),intentDeadlineMs:now+300000};
 await f.run(current.buildClaudeAcceptancePrepareProgram({context,scopes:f.scopes}));await f.run(current.buildClaudeAcceptanceSealProgram({context,processNonce:uuid(9303),sealReceiptHash:sha('final current accounting seal')}));
 const cs=f.store({...context,authority:f.finalAuthority,processNonce:uuid(9303)}),r=await cs.selectIntent();assert.equal(r.status,'ready');return{cs,context,original:{logicalRunId:r.logicalRunId,runId:r.kernelRunId,ownerId:r.ownerId,deadlineMs:r.deadlineMs}};
}
async function accounting(f){if(release){for(const row of release.claudeReviewerReleaseAccountingSchemaStatements)await f.run([{...row,params:[]}]);await f.run(release.buildClaudeReleaseClassificationProgram());}}
test('release current preserves both full holds and leaves routine allowance untouched through real admission and settlement',{timeout:60000},async t=>{
 const f=await originalPartial(t);let cs,cb,cl;try{await upgrade(f);assert.equal(decode(await f.run(transition(f))).status,'retired');const originals=await snapshot(f);await accounting(f);
 const x=await finalCurrent(f);cs=x.cs;const o=x.original;cb=f.budget({authority:f.finalAuthority,releaseAccounting:true});cl=f.life({authority:f.finalAuthority,currentAcceptance:true});
 assert.equal((await cb.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:f.finalAuthority.sourceHash})).status,'admitted');assert.equal((await cl.claim(o)).status,'claimed');
 const q={attemptId:uuid(9304),runId:o.logicalRunId,kernelRunId:o.runId,ownerId:o.ownerId,role:'batch',...f.finalAuthority,requestHash:sha('real-shaped final acceptance request'),requestBytes:40000,imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:o.deadlineMs};
 const reserved=await cb.reserve(q);assert.equal(reserved.status,'admitted');assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,12122880);assert.equal((await cb.settle(reserved,usage)).status,'settled');
 const [budget]=await f.query('SELECT * FROM app_review_claude_state');for(const k of ['begins','attempts','request_bytes','day_reserved_micro_usd','day_charged_micro_usd'])assert.equal(budget[k],0,k);assert.equal(budget.held_micro_usd,8081920);
 const sums=await f.query('SELECT sum(begins)begins,sum(attempts)attempts,sum(request_bytes)request_bytes,sum(reserved_micro_usd)reserved,sum(charged_micro_usd)charged FROM app_review_claude_release_days');assert.equal(sums[0].begins,8);assert.equal(sums[0].attempts,7);assert.equal(sums[0].reserved,8081920);assert.equal(sums[0].charged,1500);
 for(const table of ['app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs']){const rows=await f.query('SELECT * FROM '+table);assert.deepEqual(rows.filter(r=>originals[table].some(old=>(old.run_id??old.attempt_id)===(r.run_id??r.attempt_id))),originals[table]);}
 }finally{await cs?.close();await cb?.close();await cl?.close();await f.close();}
});
test('release admission bypasses routine counters only; rolling spend and unrelated routine caps remain enforced',{timeout:60000},async t=>{
 const f=await originalPartial(t);let cs,cb,cl;try{await upgrade(f);assert.equal(decode(await f.run(transition(f))).status,'retired');await accounting(f);const initial=await f.query('SELECT * FROM app_review_claude_release_baseline');await assert.rejects(f.run(release.buildClaudeReleaseClassificationProgram()));assert.deepEqual(await f.query('SELECT * FROM app_review_claude_release_baseline'),initial);
 await f.query('UPDATE app_review_claude_state SET begins=128,attempts=128,request_bytes=16777216,day_reserved_micro_usd=0,day_charged_micro_usd=10000000');const x=await finalCurrent(f);cs=x.cs;const o=x.original;cb=f.budget({authority:f.finalAuthority,releaseAccounting:true});cl=f.life({authority:f.finalAuthority,currentAcceptance:true});
 assert.equal((await cb.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:f.finalAuthority.sourceHash})).status,'admitted');const claimed=await cl.claim(o);assert.equal(claimed.status,'claimed');
 const q={attemptId:uuid(9404),runId:o.logicalRunId,kernelRunId:o.runId,ownerId:o.ownerId,role:'batch',...f.finalAuthority,requestHash:sha('bounded release request'),requestBytes:40000,imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:o.deadlineMs};
 const reserved=await cb.reserve(q);assert.equal(reserved.status,'admitted');assert.equal((await cb.reserve({...q,attemptId:uuid(9405)})).status,'denied');assert.equal((await cb.settle(reserved,usage)).status,'settled');
 // Native ledger fixture at the rolling boundary: no request is dispatched.
 const [d]=await f.query('SELECT day FROM app_review_claude_state');await f.query('INSERT INTO app_review_claude_days VALUES(?,?,?)',[d.day,10000000,f.input.previousContext.deadlineMs+1]);await f.query('UPDATE app_review_claude_release_days SET charged_micro_usd=140000000 WHERE day=?',[d.day]);assert.equal((await cb.reserve({...q,attemptId:uuid(9406)})).status,'denied');
 for(const c of claimed.records)assert.equal((await cl.recordCase(o,{streamId:c.stream_id,phase:c.phase,hostRevision:c.host_revision,outcome:'pending',reason:'fixture',report:'{"complete":false}'})).status,'recorded');await cl.finish(o,{outcome:'known'});await cb.endRun({runId:o.logicalRunId,outcome:'known'});await cs.finish({original:o,outcome:'known'});
 await f.query('UPDATE app_review_worker_control SET enabled=1');assert.equal((await cb.beginRun({runId:uuid(9499),role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:f.finalAuthority.sourceHash})).status,'denied');
 const [b]=await f.query('SELECT * FROM app_review_claude_state');assert.equal(b.begins,128);assert.equal(b.attempts,128);assert.equal(b.request_bytes,16777216);assert.equal(b.day_charged_micro_usd,10000000);assert.equal(b.held_micro_usd,8081920);
 }finally{await cs?.close();await cb?.close();await cl?.close();await f.close();}
});
test('release settlement across UTC midnight retains its original cost day and cannot debit routine money',{timeout:60000},async t=>{
 const f=await originalPartial(t);let cs,cb,cl;try{await upgrade(f);assert.equal(decode(await f.run(transition(f))).status,'retired');await accounting(f);const nearMidnight=Math.ceil((f.input.previousContext.deadlineMs+86400000)/86400000)*86400000-1000;await f.setClock(nearMidnight);t.mock.timers.setTime(nearMidnight);const x=await finalCurrent(f,nearMidnight);cs=x.cs;const o=x.original;cb=f.budget({authority:f.finalAuthority,releaseAccounting:true});cl=f.life({authority:f.finalAuthority,currentAcceptance:true});assert.equal((await cb.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:f.finalAuthority.sourceHash})).status,'admitted');assert.equal((await cl.claim(o)).status,'claimed');
 const q={attemptId:uuid(9504),runId:o.logicalRunId,kernelRunId:o.runId,ownerId:o.ownerId,role:'batch',...f.finalAuthority,requestHash:sha('midnight release request'),requestBytes:40000,imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:o.deadlineMs};const r=await cb.reserve(q);assert.equal(r.status,'admitted');await f.setClock(nearMidnight+2000);t.mock.timers.setTime(nearMidnight+2000);assert.equal((await cb.settle(r,usage)).status,'settled');const [d]=await f.query('SELECT * FROM app_review_claude_release_days WHERE day=?',[r.day]);assert.equal(d.charged_micro_usd,300);assert.equal(d.reserved_micro_usd,0);assert.equal((await f.query('SELECT held_micro_usd,day_charged_micro_usd,day_reserved_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,8081920);assert.deepEqual(await f.query('SELECT * FROM app_review_claude_days'),[]);
 }finally{await cs?.close();await cb?.close();await cl?.close();await f.close();}
});
test('finite external release costs are immutable, counted in rolling spend, and duplicate imports roll back classification',{timeout:60000},async t=>{
 const f=await originalPartial(t);try{await upgrade(f);assert.equal(decode(await f.run(transition(f))).status,'retired');for(const row of release.claudeReviewerReleaseAccountingSchemaStatements)await f.run([{...row,params:[]}]);const rows=[{receiptHash:sha('real-shaped immutable local journal'),day:new Date(f.now).toISOString().slice(0,10),chargedMicroUsd:2548956,calls:240,requestBytes:6000000}],external=release.buildClaudeReleaseExternalProgram(rows);
 await assert.rejects(f.run([...release.buildClaudeReleaseClassificationProgram(),...external,...external]));assert.deepEqual(await f.query('SELECT * FROM app_review_claude_release_baseline'),[]);assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,8081920);
 const out=await f.run([...release.buildClaudeReleaseClassificationProgram(),...external]);assert.deepEqual(JSON.parse(out.at(-1).results[0].wire),{status:'accounted',rows:1,chargedMicroUsd:2548956,calls:240,requestBytes:6000000});await assert.rejects(f.query('DELETE FROM app_review_claude_release_external'));await assert.rejects(f.query('UPDATE app_review_claude_release_external SET charged_micro_usd=0'));assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,8081920);
 }finally{await f.close();}
});
test('final retirement and cost classification commit in one native batch or both roll back',{timeout:60000},async t=>{
 assert.equal(typeof release.buildClaudeFinalHandoverProgram,'function','atomic handover builder required');
 const f=await originalPartial(t);try{await upgrade(f);for(const row of release.claudeReviewerReleaseAccountingSchemaStatements)await f.run([{...row,params:[]}]);const before=await snapshot(f),rows=[{receiptHash:sha('atomic local costs'),day:new Date(f.now).toISOString().slice(0,10),chargedMicroUsd:2548956,calls:240,requestBytes:6000000}],p=release.buildClaudeFinalHandoverProgram(f.input,rows);
 await assert.rejects(f.run([...p,{sql:"SELECT json('forced failure after accounting')",params:[]}]));assert.deepEqual(await snapshot(f),before);assert.deepEqual(await f.query('SELECT * FROM app_review_claude_retired_replay'),[]);assert.deepEqual(await f.query('SELECT * FROM app_review_claude_release_baseline'),[]);
 await f.run(p);const receipt=await f.run(release.buildClaudeFinalHandoverReadbackProgram(f.input,rows));assert.equal(JSON.parse(receipt[0].results[0].wire).status,'retired');assert.equal(JSON.parse(receipt[1].results[0].wire).chargedMicroUsd,2548956);assert.equal(JSON.parse(receipt[2].results[0].wire).heldMicroUsd,8081920);const after=await snapshot(f);await assert.rejects(f.run(p));assert.deepEqual(await snapshot(f),after);
 }finally{await f.close();}
});


test('final retirement accepts a later native millisecond but rolls back backward time and original expiry',{timeout:60000},async t=>{
 const f=await originalPartial(t);try{await upgrade(f);for(const row of release.claudeReviewerReleaseAccountingSchemaStatements)await f.run([{...row,params:[]}]);
  const before=await snapshot(f),started=f.input.previousContext.deadlineMs+1,costs=[{receiptHash:sha('clock boundary local costs'),day:new Date(f.now).toISOString().slice(0,10),chargedMicroUsd:2548956,calls:240,requestBytes:6000000}],p=release.buildClaudeFinalHandoverProgram(f.input,costs);
  const stepped=delta=>[p[0],{sql:'UPDATE fixture_clock SET ms=ms+?',params:[delta]},...p.slice(1)];
  for(const delta of [-1,5000]){
   await assert.rejects(f.run(stepped(delta)),/claude_final_transition_final_denied/);
   assert.deepEqual(await snapshot(f),before);assert.deepEqual(await f.query('SELECT ms FROM fixture_clock'),[{ms:started}]);
   for(const table of ['app_review_claude_retired_replay','app_review_claude_final_transition_command','app_review_claude_release_baseline','app_review_claude_release_external'])assert.deepEqual(await f.query('SELECT * FROM '+table),[]);
  }
  await f.run(stepped(1));
  const receipts=await f.run(release.buildClaudeFinalHandoverReadbackProgram(f.input,costs));assert.equal(JSON.parse(receipts[0].results[0].wire).status,'retired');assert.equal(JSON.parse(receipts[1].results[0].wire).chargedMicroUsd,2548956);assert.equal(JSON.parse(receipts[2].results[0].wire).heldMicroUsd,8081920);
  assert.equal((await f.query("SELECT json_extract(budget_json,'$.last_ms') last_ms FROM app_review_claude_release_baseline"))[0].last_ms,started);
  assert.equal((await f.query('SELECT last_ms FROM app_review_claude_state'))[0].last_ms,started+1);
  for(const table of ['app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs','app_review_claude_retired_current'])assert.deepEqual(await f.query('SELECT * FROM '+table),before[table]);
 }finally{await f.close();}
});
