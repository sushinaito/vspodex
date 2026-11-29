import test from 'node:test';import assert from 'node:assert/strict';import{createHash}from'node:crypto';import{createRequire}from'node:module';import{existsSync,mkdtempSync,writeFileSync,rmSync}from'node:fs';import{tmpdir}from'node:os';import{fileURLToPath,pathToFileURL}from'node:url';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
import * as schema from './claude-reviewer-acceptance-schema.mjs';import * as replay from './claude-reviewer-replay-schema.mjs';
const retirementURL=new URL('./claude-reviewer-retire-current-schema.mjs',import.meta.url),retirement=existsSync(retirementURL)?await import(retirementURL):undefined;
const historyURL=new URL('./claude-reviewer-pilot-history-schema.mjs',import.meta.url),history=existsSync(historyURL)?await import(historyURL):undefined;
const root=fileURLToPath(new URL('../../',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),sha=s=>createHash('sha256').update(s).digest('hex');
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)",fakeClock='(SELECT ms FROM fixture_clock)',fixtureClock=fakeClock;
const authority={workerId:uuid(1),generation:'a'.repeat(32),sourceHash:sha('trusted replay system')},identity={snapshotId:'fixture',catalogHash:'c'.repeat(64)};
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};
async function fixtureCurrent({literalClock=false,stoppedRecovery=false}={}){const now=Date.now(),dir=mkdtempSync(tmpdir()+'/claude-current-native-'),sqlClock=sql=>literalClock?sql:sql.replaceAll(clock,fakeClock);let mf;try{
 const built=await tools('esbuild').build({stdin:{contents:`export{createClaudeReviewReplayStore}from'${root}apps/worker/src/review/claude-review-replay-store.ts';export{createClaudeCurrentAcceptanceStore}from'${root}apps/worker/src/review/claude-review-acceptance-store.ts';export{createClaudeReviewBudget}from'${root}apps/worker/src/review/claude-review-budget.ts';export{createClaudeReviewLifecycle}from'${root}apps/worker/src/review/claude-review-lifecycle.ts';`,resolveDir:root},bundle:true,write:false,format:'esm',platform:'node'});writeFileSync(dir+'/store.mjs',built.outputFiles[0].text);const mod=await import(pathToFileURL(dir+'/store.mjs')),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'current',modules:true,script:'export default{fetch(){return new Response("local only")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'current'}}]}),telemetry:{enabled:false}});const db=await mf.getD1Database('DB');
 for(const sql of['CREATE TABLE fixture_clock(ms INTEGER)','CREATE TABLE _d1_import_state(id INTEGER,snapshot_id TEXT,catalog_hash TEXT)','CREATE TABLE public__channel(id TEXT PRIMARY KEY,display_name TEXT,is_active INTEGER,review_status TEXT)','CREATE TABLE public__stream(id TEXT PRIMARY KEY,channel_id TEXT,title TEXT,description TEXT,status TEXT,is_hidden INTEGER,scheduled_start_at TEXT,actual_start_at TEXT,actual_end_at TEXT)','CREATE TABLE app_correction_revision(stream_id TEXT PRIMARY KEY,host_revision TEXT)'])await db.prepare(sql).run();await db.prepare('INSERT INTO fixture_clock VALUES(?)').bind(now).run();await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(identity.snapshotId,identity.catalogHash).run();
 for(const row of(await import('./claude-reviewer-lifecycle-schema.mjs')).claudeReviewerLifecycleSchemaStatements)await db.prepare(sqlClock(row.sql)).run();const originalBudget=(await import('./claude-reviewer-budget-schema.mjs')).buildClaudeReviewerBudgetSchema('lifecycle-v0');for(const row of(history?history.deriveClaudePilotHistoryRetainedBudgetSchema(replay.deriveClaudeReplayRetainedBudgetSchema(originalBudget)):originalBudget))await db.prepare(sqlClock(row.sql)).run();for(const row of(await import('./claude-reviewer-replay-schema.mjs')).claudeReviewerReplaySchemaStatements)await db.prepare(sqlClock(row.sql)).run();for(const row of schema.claudeReviewerAcceptanceSchemaStatements)await db.prepare(sqlClock(row.sql)).run();
 if(history)for(const row of history.claudeReviewerPilotHistorySchemaStatements)await db.prepare(sqlClock(row.sql)).run();await db.prepare('CREATE TABLE app_correction_tool(id INTEGER PRIMARY KEY)').run();if(retirement)for(const row of retirement.claudeReviewerRetireCurrentSchemaStatements)await db.prepare(sqlClock(row.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(row.sql).sql:row.sql)).run();
 const stoppedURL=new URL('./claude-reviewer-stopped-replay-upgrade.mjs',import.meta.url);if(stoppedRecovery&&existsSync(stoppedURL)){const m=await import(stoppedURL);for(const row of m.claudeReviewerStoppedReplaySchemaStatements)await db.prepare(sqlClock(row.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(row.sql).sql:row.sql)).run();}
 await db.prepare('INSERT INTO public__channel VALUES(?,?,1,?)').bind(uuid(2),'Host','approved').run();const scopes=[];for(let n=0;n<5;n++){const id=uuid(10+n),phase=n%2?'live':'scheduled';await db.prepare('INSERT INTO public__stream VALUES(?,?,?,?,?,0,?,?,NULL)').bind(id,uuid(2),'Title','Description',phase,new Date(now+3600000).toISOString(),phase==='live'?new Date(now).toISOString():null).run();await db.prepare('INSERT INTO app_correction_revision VALUES(?,?)').bind(id,'d'.repeat(32)).run();if(n<4)scopes.push({streamId:id,phase,hostRevision:'d'.repeat(32)});}
 const context={intentHash:'e'.repeat(64),commit:'f'.repeat(40),profileHash:'1'.repeat(64),schemaHash:'2'.repeat(64),...identity,...authority,logicalRunId:uuid(100),kernelRunId:uuid(101),ownerId:uuid(102),intentDeadlineMs:now+540000};let effect,delayFinal=false,boundary;const refs=new WeakMap(),wrap=s=>{const v={bind:(...a)=>wrap(s.bind(...a))};refs.set(v,s);return v;};const binding={prepare:sql=>wrap(db.prepare(sqlClock(sql))),batch:list=>{const original=list.map(x=>refs.get(x)),work=()=>delayFinal?db.batch([...original.slice(0,2),db.prepare(`SELECT ${clock} before_ms`),db.prepare('WITH RECURSIVE delay(n)AS(VALUES(1)UNION ALL SELECT n+1 FROM delay WHERE n<200000)SELECT sum(length(randomblob(4096)))delay_bytes FROM delay'),db.prepare(`SELECT ${clock} after_ms`),original[2]]).then(r=>{boundary={beforeMs:r[2].results[0].before_ms,afterMs:r[4].results[0].after_ms};return[r[0],r[1],r[5]];}):db.batch(original);return effect?effect(work):work();}};
 const run=p=>db.batch(p.map(x=>db.prepare(sqlClock(x.sql)).bind(...x.params))),query=async(sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results;
 const prepare=async()=>{await run(schema.buildClaudeAcceptancePrepareProgram({context,scopes}));await run(schema.buildClaudeAcceptanceSealProgram({context,processNonce:uuid(9),sealReceiptHash:'3'.repeat(64)}));};const store=(opts={})=>mod.createClaudeCurrentAcceptanceStore(binding,{enabled:true,authority,identity,processNonce:uuid(9),intentHash:context.intentHash,commit:context.commit,profileHash:context.profileHash,schemaHash:context.schemaHash,...opts});const budget=(opts={})=>mod.createClaudeReviewBudget(binding,{enabled:true,authority,authorityKind:'lifecycle-v0',...opts}),life=(opts={})=>mod.createClaudeReviewLifecycle(binding,{enabled:true,authority,identity,currentAcceptance:true,...opts});
 return{now,context,scopes,db,run,query,prepare,store,budget,life,replayStore:opts=>mod.createClaudeReviewReplayStore(binding,{enabled:true,identity,...opts}),setEffect:v=>effect=v,setClock:ms=>db.prepare('UPDATE fixture_clock SET ms=?').bind(ms).run(),delayFinal:()=>{delayFinal=true;},boundary:()=>boundary,close:async()=>{await mf.dispose();rmSync(dir,{recursive:true,force:true});}};
 }catch(e){await mf?.dispose();rmSync(dir,{recursive:true,force:true});throw e;}}

// Reproduce the actual first-request failure through the real composed stores.
async function failedFirstAttempt(f){
 await f.prepare();const store=f.store(),budget=f.budget(),life=f.life(),r=await store.selectIntent();
 assert.equal(r.status,'ready');const original={logicalRunId:r.logicalRunId,runId:r.kernelRunId,ownerId:r.ownerId,deadlineMs:r.deadlineMs};
 assert.equal((await budget.beginRun({runId:original.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:original.deadlineMs,sourceHash:authority.sourceHash})).status,'admitted');
 assert.equal((await life.claim(original)).status,'claimed');
 const reservation=await budget.reserve({attemptId:uuid(90000),runId:original.logicalRunId,kernelRunId:original.runId,ownerId:original.ownerId,role:'batch',...authority,requestHash:sha('failed first request'),requestBytes:26240,imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:original.deadlineMs});assert.equal(reservation.status,'admitted');
 assert.equal((await budget.endRun({runId:original.logicalRunId,outcome:'unknown'})).status,'retained');
 assert.equal((await store.finish({original,outcome:'unknown'})).status,'retained');await store.close();await budget.close();await life.close();
 await f.setClock(original.deadlineMs+1);return original;
}
const tables=['app_review_claude_state','app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs','app_review_claude_lifecycle_cases','app_review_claude_acceptance_state','app_review_claude_acceptance_scopes'];
const snapshot=f=>Promise.all(tables.map(t=>f.query('SELECT * FROM '+t)));
const input=f=>({previousContext:f.context,previousProcessNonce:uuid(9),previousSealReceiptHash:'3'.repeat(64),closureReceiptHash:sha('local fixture genuine closed old generation'),newAuthority:{workerId:uuid(8100),generation:'b'.repeat(32),sourceHash:sha('new reviewed runtime')}});
function program(f,overrides={}){const i={...input(f),...overrides};if(retirement)return retirement.buildClaudeRetireCurrentProgram(i);return history.buildClaudeAcceptanceReplaceKnownProgram({previousContext:f.context,previousProcessNonce:uuid(9),previousSealReceiptHash:'3'.repeat(64),priorResultReceiptHash:i.closureReceiptHash,context:{...f.context,...i.newAuthority,intentHash:'7'.repeat(64),logicalRunId:uuid(8000),kernelRunId:uuid(8001),ownerId:uuid(8002)},scopes:f.scopes});}
const wire=r=>JSON.parse(r[1].results[0].wire);

test('expired zero-operation current pilot retires without settling its model attempt or changing original rows',{timeout:30000},async()=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);const before=await snapshot(f);const result=wire(await f.run(program(f)));
  assert.equal(result.status,'retired');
  const after=await snapshot(f);assert.deepEqual(after.slice(1,4),before.slice(1,4));
  assert.deepEqual(after[0][0],{...before[0][0],active_run_id:null,last_ms:f.now+240001});
  assert.deepEqual(after.slice(4),[[],[],[]]);
  const rows=await f.query('SELECT archive_json FROM app_review_claude_retired_current');assert.equal(rows.length,1);
  const archive=JSON.parse(rows[0].archive_json);assert.deepEqual(archive,{budget:before[0][0],run:before[1][0],attempt:before[2][0],kernel:before[3][0],cases:before[4],acceptance:before[5][0],scopes:before[6]});
  assert.equal(wire(await f.run(program(f))).status,'denied');
  await assert.rejects(f.query('UPDATE app_review_worker_control SET worker_id=?,generation=?,enabled=1',[authority.workerId,authority.generation]),/retired_generation/);
  assert.equal(after[0][0].held_micro_usd,4040960);assert.equal(after[0][0].day_reserved_micro_usd,4040960);assert.equal(after[2][0].state,'reserved');assert.equal(after[1][0].state,'unknown');
  await assert.rejects(f.query("UPDATE app_review_claude_attempts SET state='settled',actual_micro_usd=0,usage_json=?,settled_ms=? WHERE attempt_id=?",[JSON.stringify(usage),f.now+240001,uuid(90000)]));
  await assert.rejects(f.query('DELETE FROM app_review_claude_retired_current'));
  await assert.rejects(f.query("UPDATE app_review_claude_retired_current SET request_json='{}'"),/immutable/);
 }finally{await f.close();}
});

test('retirement requires expired old clocks and exact original identities and preserves state on rejection',{timeout:30000},async()=>{
 const f=await fixtureCurrent();try{
  const o=await failedFirstAttempt(f);await f.setClock(o.deadlineMs);const before=await snapshot(f);
  assert.equal(wire(await f.run(program(f))).status,'denied');assert.deepEqual(await snapshot(f),before);
  await f.setClock(o.deadlineMs+1);
  for(const overrides of[{previousProcessNonce:uuid(999)},{previousSealReceiptHash:'6'.repeat(64)},{newAuthority:authority},{previousContext:{...f.context,catalogHash:'9'.repeat(64)}}]){
   assert.equal(wire(await f.run(program(f,overrides))).status,'denied');assert.deepEqual(await snapshot(f),before);
  }
 }finally{await f.close();}
});

test('a distinct current pilot can start while the retired reservation still consumes its full budget',{timeout:30000},async(t)=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);assert.equal(wire(await f.run(program(f))).status,'retired');
  const a=input(f).newAuthority,context={...f.context,...a,intentHash:'7'.repeat(64),logicalRunId:uuid(8000),kernelRunId:uuid(8001),ownerId:uuid(8002)};
  await f.run(schema.buildClaudeAcceptancePrepareProgram({context,scopes:f.scopes}));
  await assert.rejects(f.run(schema.buildClaudeAcceptanceSealProgram({context,processNonce:uuid(9),sealReceiptHash:'8'.repeat(64)})),/nonce_reused/);
  await f.run(schema.buildClaudeAcceptanceSealProgram({context,processNonce:uuid(8003),sealReceiptHash:'8'.repeat(64)}));
  t.mock.timers.enable({apis:['Date'],now:f.now+240001});
  const s=f.store({...context,authority:a,processNonce:uuid(8003)}),b=f.budget({authority:a}),l=f.life({authority:a}),r=await s.selectIntent();assert.equal(r.status,'ready');
  const o={logicalRunId:r.logicalRunId,runId:r.kernelRunId,ownerId:r.ownerId,deadlineMs:r.deadlineMs};
  assert.equal((await b.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:a.sourceHash})).status,'admitted');assert.equal((await l.claim(o)).status,'claimed');
  assert.equal((await b.reserve({attemptId:uuid(90001),runId:o.logicalRunId,kernelRunId:o.runId,ownerId:o.ownerId,role:'batch',...a,requestHash:sha('distinct new request'),requestBytes:100,imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:o.deadlineMs})).status,'admitted');
  assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,8081920);
  await s.close();await b.close();await l.close();
 }finally{await f.close();}
});

test('the replay preparation may ignore only the exact retired kernel while other held kernels remain blockers',{timeout:30000},async()=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);assert.equal(wire(await f.run(program(f))).status,'retired');
  const mapping=Array.from({length:40},(_,ordinal)=>({ordinal,caseId:uuid(10000+ordinal),sourceReceiptHash:sha('source'+ordinal),goldReceiptHash:sha('gold'+ordinal),logicalRunId:uuid(20000+ordinal),kernelRunId:uuid(30000+ordinal),ownerId:uuid(40000+ordinal),attemptId:uuid(50000+ordinal)}));
  const context={cohortHash:sha(JSON.stringify(mapping.map(x=>x.caseId))),manifestHash:'d'.repeat(64),commit:'e'.repeat(40),profileHash:'f'.repeat(64),schemaHash:'1'.repeat(64),...identity,...input(f).newAuthority,deadlineMs:f.now+7200000};
  const build=retirement?.buildClaudeReplayPrepareAfterRetirementProgram??replay.buildClaudeReplayPrepareProgram;
  await f.query('INSERT INTO app_review_claude_lifecycle_runs(run_id,logical_run_id,role,owner_id,worker_id,generation,source_hash,started_ms,lease_until,state) VALUES(?,?,?,?,?,?,?,?,?,?)',[uuid(70000),uuid(70001),'batch',uuid(70002),uuid(70003),'c'.repeat(32),sha('unrelated'),f.now,f.now+240000,'running']);
  await assert.rejects(f.run(build({context,mapping})),/prepare_denied/);
  await f.query('UPDATE app_review_claude_lifecycle_runs SET state=? WHERE run_id=?',['known',uuid(70000)]);
  const result=await f.run(build({context,mapping}));assert.equal(result[1].results[0].state,'loading');
 }finally{await f.close();}
});

test('nonzero operations, case output, and a pending correction cannot be retired',{timeout:30000},async()=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);
  const variants=[
   ["UPDATE app_review_claude_lifecycle_runs SET operations=1","UPDATE app_review_claude_lifecycle_runs SET operations=0"],
   ["UPDATE app_review_claude_lifecycle_cases SET report='{}'","UPDATE app_review_claude_lifecycle_cases SET report=NULL"],
   ["UPDATE app_review_claude_lifecycle_cases SET disposition_audit='{}'","UPDATE app_review_claude_lifecycle_cases SET disposition_audit=NULL"],
   ["INSERT INTO app_correction_tool VALUES(1)","DELETE FROM app_correction_tool"],
  ];
  for(const [alter,restore]of variants){await f.query(alter);const before=await snapshot(f);assert.equal(wire(await f.run(program(f))).status,'denied');assert.deepEqual(await snapshot(f),before);await f.query(restore);}
  assert.equal((await f.query('SELECT count(*) n FROM app_review_claude_retired_current'))[0].n,0);
 }finally{await f.close();}
});

test('retirement wire statements preserve native CASE compatibility and finite frame bounds',()=>{
 assert.ok(retirement);const rows=retirement.claudeReviewerRetireCurrentSchemaStatements;
 assert.ok(rows.length<50);
 for(const row of rows){const sql=row.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(row.sql).sql:row.sql;assert.ok(Buffer.byteLength(JSON.stringify({mode:'batch',statements:[{sql,params:[]}]}))<131072);}
});

test('native retirement rejects malformed new authority and closure metadata before changing any original',{timeout:30000},async()=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);const before=await snapshot(f);
  for(const mutate of[v=>v.newAuthority.generation='g'.repeat(32),v=>v.newAuthority.workerId=123,v=>v.newAuthority.sourceHash='x'.repeat(64),v=>v.closureReceiptHash='bad',v=>v.newAuthority.extra=true]){
   const rows=program(f),request=JSON.parse(rows[0].params[0]);mutate(request);
   await assert.rejects(f.run([{...rows[0],params:[JSON.stringify(request)]},...rows.slice(1)]),/retire_command_denied/);
   assert.deepEqual(await snapshot(f),before);
  }
 }finally{await f.close();}
});

test('retirement finalization uses the original start clock and atomically rolls back an expired batch',{timeout:30000},async()=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);const before=await snapshot(f),p=program(f);
  await assert.rejects(f.run([...p.slice(0,2),{sql:'UPDATE fixture_clock SET ms=ms+5000',params:[]},p[2]]),/retire_final_denied/);
  assert.deepEqual(await snapshot(f),before);assert.equal((await f.query('SELECT count(*) n FROM app_review_claude_retired_current'))[0].n,0);
  const result=await f.run([...p.slice(0,2),{sql:'UPDATE fixture_clock SET ms=ms+1',params:[]},p[2]]);
  assert.equal(wire(result).status,'retired');assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,4040960);
 }finally{await f.close();}
});

test('a known new current run settles and can use known replacement while preserving the retired hold',{timeout:30000},async t=>{
 const f=await fixtureCurrent();try{
  await failedFirstAttempt(f);const old=(await snapshot(f)).slice(1,4);assert.equal(wire(await f.run(program(f))).status,'retired');
  const a=input(f).newAuthority,context={...f.context,...a,intentHash:sha('distinct intent'),logicalRunId:uuid(8000),kernelRunId:uuid(8001),ownerId:uuid(8002)};
  await f.run(schema.buildClaudeAcceptancePrepareProgram({context,scopes:f.scopes}));await f.run(schema.buildClaudeAcceptanceSealProgram({context,processNonce:uuid(8003),sealReceiptHash:'8'.repeat(64)}));
  t.mock.timers.enable({apis:['Date'],now:f.now+240001});
  const s=f.store({...context,authority:a,processNonce:uuid(8003)}),b=f.budget({authority:a,replayRetention:true,pilotHistoryRetention:true}),l=f.life({authority:a,replayRetention:true,pilotHistoryRetention:true}),r=await s.selectIntent(),o={logicalRunId:r.logicalRunId,runId:r.kernelRunId,ownerId:r.ownerId,deadlineMs:r.deadlineMs};
  assert.equal(r.status,'ready');assert.equal((await b.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:a.sourceHash})).status,'admitted');
  const claim=await l.claim(o);assert.equal(claim.status,'claimed');
  const reservation=await b.reserve({attemptId:uuid(90001),runId:o.logicalRunId,kernelRunId:o.runId,ownerId:o.ownerId,role:'batch',...a,requestHash:sha('distinct settled request'),requestBytes:100,imageCount:0,imageBytes:0,imageHash:sha('[]'),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:o.deadlineMs});
  assert.equal(reservation.status,'admitted');assert.equal((await b.settle(reservation,usage)).actualMicroUsd,300);
  for(const x of claim.records)assert.equal((await l.recordCase(o,{streamId:x.stream_id,phase:x.phase,hostRevision:x.host_revision,outcome:'pending',reason:'local fixture abstention',report:'{"complete":false}'})).status,'recorded');
  assert.equal((await l.finish(o,{outcome:'known'})).status,'recorded');assert.equal((await b.endRun({runId:o.logicalRunId,outcome:'known'})).status,'ended');assert.equal((await s.finish({original:o,outcome:'known'})).status,'closed');await s.close();await b.close();await l.close();
  const money=(await f.query('SELECT held_micro_usd,day_charged_micro_usd FROM app_review_claude_state'))[0];assert.deepEqual(money,{held_micro_usd:4040960,day_charged_micro_usd:300});
  assert.deepEqual((await f.query('SELECT * FROM app_review_claude_runs WHERE run_id=?',[f.context.logicalRunId]))[0],old[0][0]);assert.deepEqual((await f.query('SELECT * FROM app_review_claude_attempts WHERE attempt_id=?',[uuid(90000)]))[0],old[1][0]);assert.deepEqual((await f.query('SELECT * FROM app_review_claude_lifecycle_runs WHERE run_id=?',[f.context.kernelRunId]))[0],old[2][0]);
  // The existing known-only replacement still works for a distinct new original.
  const next={...context,intentHash:sha('third fresh intent'),logicalRunId:uuid(81000),kernelRunId:uuid(81001),ownerId:uuid(81002)};
  const replaced=await f.run(history.buildClaudeAcceptanceReplaceKnownProgram({previousContext:context,previousProcessNonce:uuid(8003),previousSealReceiptHash:'8'.repeat(64),priorResultReceiptHash:sha('real local known result'),context:next,scopes:f.scopes}));assert.equal(wire(replaced).status,'replaced');
  assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,4040960);
 }finally{await f.close();}
});

test('stopped zero-attempt replay archives all40 but partial, admitted and unknown originals remain held',{timeout:60000},async(t)=>{
 for(const fault of ['none','partial','admitted','unknown']){
 const f=await fixtureCurrent({stoppedRecovery:true});try{
  await failedFirstAttempt(f);assert.equal(wire(await f.run(program(f))).status,'retired');
  const frozen=await Promise.all(['app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs','app_review_claude_retired_current'].map(table=>f.query('SELECT * FROM '+table)));
  const a=input(f).newAuthority,current={...f.context,...a,intentHash:'7'.repeat(64),logicalRunId:uuid(8000),kernelRunId:uuid(8001),ownerId:uuid(8002)};
  await f.run(schema.buildClaudeAcceptancePrepareProgram({context:current,scopes:f.scopes}));await f.run(schema.buildClaudeAcceptanceSealProgram({context:current,processNonce:uuid(8003),sealReceiptHash:'8'.repeat(64)}));t.mock.timers.enable({apis:['Date'],now:f.now+240001});
  const cs=f.store({...current,authority:a,processNonce:uuid(8003)}),b=f.budget({authority:a}),l=f.life({authority:a}),r=await cs.selectIntent();assert.equal(r.status,'ready');const o={logicalRunId:r.logicalRunId,runId:r.kernelRunId,ownerId:r.ownerId,deadlineMs:r.deadlineMs};assert.equal((await b.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:a.sourceHash})).status,'admitted');const claim=await l.claim(o);assert.equal(claim.status,'claimed');for(const c of claim.records)await l.recordCase(o,{streamId:c.stream_id,phase:c.phase,hostRevision:c.host_revision,outcome:'pending',reason:'bounded_fixture',report:'{"complete":false}'});assert.equal((await l.finish(o,{outcome:'known'})).status,'recorded');assert.equal((await b.endRun({runId:o.logicalRunId,outcome:'known'})).status,'ended');assert.equal((await cs.finish({original:o,outcome:'known'})).status,'closed');await cs.close();await b.close();await l.close();
  const mapping=Array.from({length:40},(_,ordinal)=>{const sourceJSON=JSON.stringify({kind:'retained-d1-replay-source-v1',stream_id:uuid(10000+ordinal),channel_id:uuid(2),host_name:'Host',platform:'youtube',platform_video_id:'fixtureId12',source_start_at:new Date(f.now).toISOString(),updated_at:new Date(f.now).toISOString(),description_truncated:false,overlap:[],limitations:['retained_replay_not_original_phase'],retained_status:'ended',original_phase_verified:false,title:'untrusted title',description:'retained description',chat:[],candidates:[]});return{ordinal,caseId:uuid(10000+ordinal),sourceReceiptHash:sha(sourceJSON),goldReceiptHash:sha('gold'+ordinal),logicalRunId:uuid(20000+ordinal),kernelRunId:uuid(30000+ordinal),ownerId:uuid(40000+ordinal),attemptId:uuid(50000+ordinal),sourceJSON};});
  const ra={workerId:uuid(8100),generation:'c'.repeat(32),sourceHash:sha('replay system')},context={cohortHash:sha(JSON.stringify(mapping.map(x=>x.caseId))),manifestHash:'d'.repeat(64),commit:'e'.repeat(40),profileHash:'f'.repeat(64),schemaHash:'1'.repeat(64),...identity,...ra,deadlineMs:f.now+7200000};
  await f.run(retirement.buildClaudeReplayPrepareAfterRetirementProgram({context,mapping:mapping.map(({sourceJSON,...x})=>x)}));for(let n=0;n<40;n+=10)await f.run(replay.buildClaudeReplayLoadProgram({context,rows:mapping.slice(n,n+10)}));await f.run(replay.buildClaudeReplaySealProgram({context,processNonce:uuid(8101),sealReceiptHash:'2'.repeat(64)}));const rs=f.replayStore({...context,authority:ra,processNonce:uuid(8101)}),rb=f.budget({authority:ra,replayRetention:true,pilotHistoryRetention:true});assert.equal((await rs.selectIntent()).status,'ready');for(let n=0;n<(fault==='partial'?39:40);n++)assert.equal((await rs.readSource(n)).status,'source');if(fault!=='partial'){const opened=await rb.beginRun({runId:mapping[0].logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:f.now+(fault==='none'?480002:480001),sourceHash:ra.sourceHash});if(fault==='none')assert.deepEqual(opened,{status:'denied',reason:'slot'});else assert.equal(opened.status,'admitted');if(fault==='unknown'){const {caseId,sourceReceiptHash,goldReceiptHash,sourceJSON,...m}=mapping[0];assert.equal((await rs.admitCase({...m,deadlineMs:opened.deadlineMs})).status,'admitted');}}assert.equal((await rs.stop('budget_admission')).status,'retained');await rs.close();await rb.close();
  const priorHeader=(await f.query('SELECT * FROM app_review_claude_replay_state'))[0],prior=await f.query('SELECT * FROM app_review_claude_replay_cases ORDER BY ordinal'),ledger=await f.query('SELECT * FROM app_review_claude_state');assert.equal((await f.query('SELECT state,reason FROM app_review_claude_replay_state'))[0].state,fault==='unknown'?'unknown':'stopped');
  const next={...context,workerId:uuid(8200),generation:'d'.repeat(32),deadlineMs:f.now+7100000},fresh=mapping.map(({sourceJSON,...x})=>({...x,logicalRunId:uuid(60000+x.ordinal),kernelRunId:uuid(61000+x.ordinal),ownerId:uuid(62000+x.ordinal),attemptId:uuid(63000+x.ordinal)}));
  const replace=overrides=>history.buildClaudeReplayReplaceKnownProgram({previousContext:context,previousProcessNonce:uuid(8101),previousSealReceiptHash:'2'.repeat(64),priorResultReceiptHash:'6'.repeat(64),context:next,mapping:fresh,...overrides});
  for(const overrides of[{previousProcessNonce:uuid(89)},{previousSealReceiptHash:'9'.repeat(64)},{mapping:fresh.map((x,i)=>i?x:{...x,goldReceiptHash:'9'.repeat(64)})}])assert.equal(JSON.parse((await f.run(replace(overrides)))[1].results[0].wire).status,'denied');
  const result=JSON.parse((await f.run(replace({})))[1].results[0].wire);if(fault!=='none'){assert.equal(result.status,'denied');assert.deepEqual(await f.query('SELECT * FROM app_review_claude_state'),ledger);assert.equal((await f.query('SELECT count(*) n FROM app_review_claude_pilot_history'))[0].n,0);continue;}assert.equal(result.status,'replaced');assert.equal(result.archiveRows,41);assert.deepEqual(await f.query('SELECT * FROM app_review_claude_state'),ledger);
  const archived=await f.query("SELECT source_json,record_json,body_json FROM app_review_claude_pilot_history WHERE kind='replay-case' ORDER BY CAST(row_key AS INTEGER)");assert.equal(archived.length,40);for(let n=0;n<40;n++){assert.equal(archived[n].source_json,prior[n].source_json);assert.equal(archived[n].record_json,null);assert.equal(JSON.parse(archived[n].body_json).state,'pending');}
  const header=JSON.parse((await f.query("SELECT body_json FROM app_review_claude_pilot_history WHERE kind='replay-header'"))[0].body_json);assert.deepEqual(header.state,priorHeader);assert.equal(header.state.state,'stopped');assert.equal(header.state.reason,'budget_admission');assert.equal((await f.query('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,4040960);
  for(let i=0;i<3;i++){const table=['app_review_claude_runs','app_review_claude_attempts','app_review_claude_lifecycle_runs'][i],key=i===1?'attempt_id':'run_id';assert.deepEqual((await f.query('SELECT * FROM '+table+' WHERE '+key+'=?',[frozen[i][0][key]]))[0],frozen[i][0]);}assert.deepEqual(await f.query('SELECT * FROM app_review_claude_retired_current'),frozen[3]);
 }finally{await f.close();t.mock.timers.reset();}
 }
});
