import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {claudeReviewerLifecycleSchemaStatements} from './claude-reviewer-lifecycle-schema.mjs';
import {buildClaudeReviewerBudgetSchema} from './claude-reviewer-budget-schema.mjs';
import * as replay from './claude-reviewer-replay-schema.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),sha=s=>createHash('sha256').update(s).digest('hex');
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};

test('actual D1 paid failure accounting is independent of a supported replay response proof',{timeout:60000},async()=>{
 const dir=mkdtempSync(tmpdir()+'/claude-replay-billing-');let mf;
 try{
  const built=await tools('esbuild').build({stdin:{contents:`export{createClaudeReplayRuntime,claudeReplaySystem}from'${root}apps/worker/src/review/claude-review-replay-runtime.ts';export{createClaudeReviewReplayStore}from'${root}apps/worker/src/review/claude-review-replay-store.ts';export{createClaudeReviewBudget}from'${root}apps/worker/src/review/claude-review-budget.ts';export{CLAUDE_REVIEW_PROFILE_PIN}from'${root}apps/worker/src/review/claude-review-profile.ts';`,resolveDir:root,sourcefile:'owned-replay-billing-fixture.ts'},bundle:true,write:false,format:'esm',platform:'node'});writeFileSync(dir+'/fixture.mjs',built.outputFiles[0].text);
  const api=await import(pathToFileURL(dir+'/fixture.mjs')),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');
  mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'billing',modules:true,script:'export default{fetch(){return new Response("local only")}}',compatibilityDate:'2026-09-01',d1Databases:{F0:'f0',F1:'f1',F2:'f2'}}]}),telemetry:{enabled:false}});
  const outcomes=[];
  for(const [index,stop] of ['refusal','max_tokens','unverified_usage'].entries()){
   const db=await mf.getD1Database('F'+index),now=Date.now(),profile={commit:'e'.repeat(40),manifestSha256:api.CLAUDE_REVIEW_PROFILE_PIN,sourceHash:sha('controlled fixture profile'),system:'controlled fixture profile',fileHashes:{'SCHEMA.json':'1'.repeat(64)}};
   const authority={workerId:uuid(1),generation:'a'.repeat(32),sourceHash:sha(api.claudeReplaySystem(profile.system))},identity={snapshotId:'fixture',catalogHash:'c'.repeat(64)};
   for(const sql of ['CREATE TABLE _d1_import_state(id INTEGER,snapshot_id TEXT,catalog_hash TEXT)','CREATE TABLE public__channel(id TEXT PRIMARY KEY,display_name TEXT,is_active INTEGER,review_status TEXT)','CREATE TABLE public__stream(id TEXT PRIMARY KEY,channel_id TEXT,title TEXT,description TEXT,status TEXT,is_hidden INTEGER,scheduled_start_at TEXT,actual_start_at TEXT,actual_end_at TEXT)','CREATE TABLE app_correction_revision(stream_id TEXT PRIMARY KEY,host_revision TEXT)'])await db.prepare(sql).run();
   await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(identity.snapshotId,identity.catalogHash).run();
   for(const row of [...claudeReviewerLifecycleSchemaStatements,...replay.deriveClaudeReplayRetainedBudgetSchema(buildClaudeReviewerBudgetSchema('lifecycle-v0')),...replay.claudeReviewerReplaySchemaStatements])await db.prepare(row.sql).run();
   await db.prepare("UPDATE app_review_worker_control SET worker_id=?,generation=?,source_hash=? WHERE role='batch'").bind(authority.workerId,authority.generation,authority.sourceHash).run();
   const mapping=Array.from({length:40},(_,ordinal)=>{const sourceJSON=JSON.stringify({kind:'retained-d1-replay-source-v1',stream_id:uuid(1000+ordinal),channel_id:uuid(2),host_name:'Host',platform:'youtube',platform_video_id:'fixtureId12',source_start_at:new Date(now).toISOString(),updated_at:new Date(now).toISOString(),description_truncated:false,overlap:[],limitations:['retained_replay_not_original_phase'],retained_status:'ended',original_phase_verified:false,title:'untrusted title',description:'retained description',chat:[],candidates:[]});return {ordinal,caseId:uuid(1000+ordinal),sourceReceiptHash:sha(sourceJSON),goldReceiptHash:sha('synthetic private reference '+ordinal),logicalRunId:uuid(2000+ordinal),kernelRunId:uuid(3000+ordinal),ownerId:uuid(4000+ordinal),attemptId:uuid(5000+ordinal),sourceJSON};});
   const context={cohortHash:sha(JSON.stringify(mapping.map(x=>x.caseId))),manifestHash:'d'.repeat(64),commit:profile.commit,profileHash:profile.manifestSha256,schemaHash:profile.fileHashes['SCHEMA.json'],...identity,...authority,deadlineMs:now+7200000},processNonce=uuid(9);
   const run=program=>db.batch(program.map(x=>db.prepare(x.sql).bind(...x.params)));
   await run(replay.buildClaudeReplayPrepareProgram({context,mapping:mapping.map(({sourceJSON,...x})=>x)}));for(let i=0;i<40;i+=10)await run(replay.buildClaudeReplayLoadProgram({context,rows:mapping.slice(i,i+10)}));await run(replay.buildClaudeReplaySealProgram({context,processNonce,sealReceiptHash:'2'.repeat(64)}));
   let nativeBatches=0,providerRequests=0;
   const binding={prepare:sql=>db.prepare(sql),batch:statements=>{nativeBatches++;return db.batch(statements);}},store=api.createClaudeReviewReplayStore(binding,{enabled:true,authority,identity,processNonce,...context}),budget=api.createClaudeReviewBudget(binding,{enabled:true,authority,authorityKind:'lifecycle-v0',replayRetention:true});
   const runtime=api.createClaudeReplayRuntime({enabled:true,processNonce,profile,readProfile:()=>profile,authority,cohortHash:context.cohortHash,manifestHash:context.manifestHash,store,budget,apiKey:'inert-fixture-key',fetchImpl:async(url,init)=>{providerRequests++;assert.equal(url,'https://api.anthropic.com/v1/messages');assert.equal(JSON.parse(init.body).messages[0].content[0].text,mapping[0].sourceJSON);const body={id:'fixture_paid_failure',type:'message',role:'assistant',model:'claude-sonnet-5-5',content:[{type:'text',text:'{"status":"pending"}'}],stop_reason:stop==='unverified_usage'?'end_turn':stop,usage:stop==='unverified_usage'?{...usage,output_tokens:4097}:usage};return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});}});
   // Only the initial five-minute startup grace is accelerated. Native SQL and
   // all provider/run deadlines use the actual wall clock; this is no hosted
   // process-nonce/management qualification.
   const originalSetTimeout=globalThis.setTimeout;let start;try{globalThis.setTimeout=(fn,ms,...args)=>originalSetTimeout(fn,ms===300000?0:ms,...args);start=runtime.start();}finally{globalThis.setTimeout=originalSetTimeout;}await start;await runtime.start();
   const ledger=(await db.prepare('SELECT state,actual_micro_usd,usage_json,request_bytes FROM app_review_claude_attempts WHERE attempt_id=?').bind(mapping[0].attemptId).all()).results[0];
   assert.equal(providerRequests,1);assert.equal(ledger.state,stop==='unverified_usage'?'reserved':'settled');assert.equal(ledger.actual_micro_usd,stop==='unverified_usage'?null:300);
   const nativeWire=JSON.parse((await run(replay.buildClaudeReplayResultProgram({context,ordinal:0})))[0].results[0].wire);
   assert.equal(nativeWire.recordJSON,null);assert.equal(nativeWire.ledgerState,ledger.state);assert.equal(nativeWire.actualMicroUsd,ledger.actual_micro_usd);assert.equal(nativeWire.ledgerAttempts,1);assert.equal(nativeWire.budgetState,'running');assert.equal(nativeWire.cohortState,'unknown');
   const status=runtime.status();assert.equal(status.state,'held');assert.equal(status.completed,0);assert.equal(status.physicalCalls,1);assert.equal(status.actualMicroUsd,stop==='unverified_usage'?0:300);assert.equal(status.settledLedgerAttempts,stop==='unverified_usage'?0:1);assert.equal(status.accountingComplete,stop!=='unverified_usage');
   assert.equal((await db.prepare('SELECT count(*)n FROM app_review_claude_replay_cases WHERE record_json IS NOT NULL').all()).results[0].n,0);assert.equal((await db.prepare('SELECT state FROM app_review_claude_runs WHERE run_id=?').bind(mapping[0].logicalRunId).all()).results[0].state,'running');
   outcomes.push({stop,providerRequests,nativeBatches,nativeWireHash:sha(JSON.stringify(nativeWire)),status});await runtime.close();
  }
  console.log(JSON.stringify({kind:'local-workerd-paid-failure-accounting',nativeClock:'literal unixepoch subsec / Date.now',fakeProvider:true,controlledStartupGrace:true,hostedQualification:false,outcomes}));
 }finally{await mf?.dispose();rmSync(dir,{recursive:true,force:true});}
});
