import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {buildClaudeReviewerV0Schema,validateClaudeReviewerV0Readiness} from './claude-reviewer-v0-schema.mjs';
import {correctionToolSchemaStatements,claudeCorrectionInitialStaleGuard} from './correction-tools-schema.mjs';
import {claudeReviewerLifecycleSchemaStatements} from './claude-reviewer-lifecycle-schema.mjs';
import {buildClaudeReviewerBudgetSchema} from './claude-reviewer-budget-schema.mjs';
import {claudeReviewerHealthSchemaStatements} from './claude-reviewer-health-schema.mjs';
import {buildClaudeReplayPrepareProgram,claudeReviewerReplaySchemaStatements,deriveClaudeReplayRetainedBudgetSchema} from './claude-reviewer-replay-schema.mjs';
import {claudeReviewerAcceptanceSchemaStatements} from './claude-reviewer-acceptance-schema.mjs';
import {claudeCorrectionAuthoritySchemaStatements} from './correction-tools-schema.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url)),web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),now=Date.parse('2026-10-08T04:00:00Z'),authority={workerId:uuid(1),generation:'a'.repeat(32),sourceHash:'b'.repeat(64)},identity={snapshotId:'fixture',catalogHash:'c'.repeat(64)};
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)",localClock='(SELECT ms FROM fixture_clock)'.padEnd(clock.length,' ');
const currentCorrection=correctionToolSchemaStatements.find(r=>r.id==='correction-tool-apply').sql;
const baselineCorrection=currentCorrection.replace(`WHEN ${claudeCorrectionInitialStaleGuard} THEN 'stale' `,'').replace(currentCorrection.split('\n').find(line=>line.endsWith("THEN 'external_removal_requires_operator'"))," WHEN lower(json_extract(request,'$.value.external_streamer_id')) IS NOT NULL AND json_extract(request,'$.value.review_status')<>'approved' THEN 'external_removal_requires_operator'");
assert.equal(createHash('sha256').update(baselineCorrection).digest('hex'),'cebd199ab109e86e1949d91f15323caddc741f78615d8e54fdd0877cc954f7e4');
const baselineAcceptanceFinal="CREATE TRIGGER app_review_claude_acceptance_command_final BEFORE DELETE ON app_review_claude_acceptance_command BEGIN SELECT CASE WHEN OLD.wire IS NULL OR CAST(unixepoch('subsec') * 1000 AS INTEGER)<OLD.started_ms OR CAST(unixepoch('subsec') * 1000 AS INTEGER)>=OLD.started_ms+5000 THEN RAISE(ABORT,'claude_acceptance_final_denied')END;END";
assert.equal(createHash('sha256').update(baselineAcceptanceFinal).digest('hex'),'3a9872092f2fef8243add5ab71b173e5465c9e5a2159f6420cb5603d7f80e369');
test('current native acceptance is in the aggregate with bounded guarded phases and one capture definition',()=>{
 const p=buildClaudeReviewerV0Schema(identity),names=p.definitions.map(x=>x.name);
 for(const name of ['app_review_claude_acceptance_state','app_review_claude_acceptance_scopes','app_review_claude_acceptance_command'])assert.ok(names.includes(name),'missing current acceptance table '+name);
 assert.equal(new Set(names).size,names.length);
 for(const name of ['app_review_claude_lifecycle_capture_0','app_review_claude_lifecycle_capture_1'])assert.match(p.definitions.find(x=>x.name===name).sql,/app_review_claude_acceptance_state/);
 for(const phase of [p.preflight,...p.installFrames.map(f=>f.statements),p.readiness])assert.ok(Buffer.byteLength(JSON.stringify({mode:'batch',statements:phase.map(({sql,params})=>({sql,params}))}))<=131072);
 assert.ok(p.installFrames.length<=8);
});
test('known-only pilot history belongs to the aggregate without reopening ordinary enrollment',()=>{
 const p=buildClaudeReviewerV0Schema(identity),names=p.definitions.map(x=>x.name);
 for(const name of ['app_review_claude_pilot_history','app_review_claude_pilot_replace_command'])assert.ok(names.includes(name),'missing fixed pilot-history object '+name);
 const commands=p.installFrames.flatMap(f=>f.statements),historyIndex=commands.findIndex(x=>/^CREATE TABLE.*app_review_claude_pilot_history\b/.test(x.sql));
 assert.ok(historyIndex>=0);
 for(const d of p.definitions.filter(x=>x.type==='trigger'&&x.sql.includes('app_review_claude_pilot_history')))assert.ok(commands.findIndex(x=>x.sql===d.restSql||x.sql===d.restSql.replace(/^CREATE TRIGGER /,'CREATE TRIGGER IF NOT EXISTS '))>historyIndex,'history-dependent trigger precedes table '+d.name);
 for(const frame of p.installFrames){assert.ok(frame.statements.length<=100);assert.ok(Buffer.byteLength(JSON.stringify({mode:'batch',statements:frame.statements.map(({sql,params})=>({sql,params}))}))<=131072);}
 assert.ok(p.installFrames.length<=8);
});
test('replay aggregation owns each object once and installs its tables before capture/admission fences',()=>{
 const p=buildClaudeReviewerV0Schema(identity),names=p.definitions.map(x=>x.name);
 assert.equal(new Set(names).size,names.length);
 for(const name of ['app_review_claude_replay_state','app_review_claude_replay_cases','app_review_claude_replay_command'])assert.ok(names.includes(name),'missing replay table '+name);
 const commands=p.installFrames.flatMap(x=>x.statements),table=commands.findIndex(x=>/^CREATE TABLE.*app_review_claude_replay_state\b/.test(x.sql));
 for(const name of ['app_review_claude_lifecycle_capture_0','app_review_claude_lifecycle_capture_1']){
  const def=p.definitions.find(x=>x.name===name);assert.match(def.sql,/NOT EXISTS\(SELECT 1 FROM app_review_claude_replay_state WHERE state<>'released'\)/);
  assert.ok(commands.findIndex(x=>x.sql===def.restSql)>table);
 }
 assert.ok(p.installFrames.length>2,'replay must use bounded guarded phases');
 for(const frame of p.installFrames){assert.ok(frame.statements.length<=100);assert.ok(Buffer.byteLength(JSON.stringify({mode:'batch',statements:frame.statements.map(({sql,params})=>({sql,params}))}))<=131072);assert.match(frame.statements[0].sql,/_d1_import_state/);}
});
test('the fixed v0 install owns original Claude admission and final correction guards',()=>{
 const plan=buildClaudeReviewerV0Schema(identity);
 for(const name of ['app_claude_correction_original_admit','app_claude_correction_original_final'])assert.ok(plan.definitions.some(row=>row.name===name&&row.type==='trigger'),'missing original-authority guard '+name);
 assert.ok(plan.installFrames.length<=8);assert.equal(plan.installFrames[0].id,'install');assert.equal(plan.installFrames.at(-1).id,'install-corrections');assert.equal(plan.definitions.length,93);
 for(const frame of plan.installFrames)assert.ok(Buffer.byteLength(JSON.stringify({mode:'batch',statements:frame.statements.map(({sql,params})=>({sql,params}))}))<=131072);
});
async function fixture(){
 const dir=mkdtempSync(tmpdir()+'/claude-v0-schema-');let mf;try{
  const built=await tools('esbuild').build({stdin:{contents:`export{createClaudeReviewLifecycle}from'${root}apps/worker/src/review/claude-review-lifecycle.ts';export{createClaudeReviewBudget}from'${root}apps/worker/src/review/claude-review-budget.ts';export{createClaudeReviewHealth}from'${root}apps/worker/src/review/claude-review-health.ts';`,resolveDir:root,sourcefile:'owned-composed-schema-fixture.ts'},bundle:true,write:false,format:'esm',platform:'node'});writeFileSync(dir+'/store.mjs',built.outputFiles[0].text);const modules=await import(pathToFileURL(dir+'/store.mjs')),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'claude-v0',modules:true,script:'export default{fetch(){return new Response("local only")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'v0'}}]}),telemetry:{enabled:false}});const db=await mf.getD1Database('DB');
  for(const sql of ['CREATE TABLE fixture_clock(ms INTEGER)','CREATE TABLE _d1_import_state(id INTEGER,snapshot_id TEXT,catalog_hash TEXT)','CREATE TABLE public__channel(id TEXT PRIMARY KEY,display_name TEXT,is_active INTEGER,review_status TEXT)','CREATE TABLE public__stream(id TEXT PRIMARY KEY,channel_id TEXT,title TEXT,description TEXT,status TEXT,is_hidden INTEGER,scheduled_start_at TEXT,actual_start_at TEXT,actual_end_at TEXT,thumbnail_url TEXT)','CREATE TABLE public__stream_event(id TEXT PRIMARY KEY)','CREATE TABLE public__stream_event_stream(stream_id TEXT PRIMARY KEY,event_id TEXT,added_reason TEXT,added_at TEXT)','CREATE TABLE public__stream_classification(stream_id TEXT PRIMARY KEY,stream_type TEXT,game_canonical TEXT,resolved_topic_slug TEXT,confidence REAL,model TEXT,raw_json TEXT,classified_at TEXT)','CREATE TABLE public__chat_event(id TEXT PRIMARY KEY,stream_id TEXT,author_display_name TEXT,author_channel_uuid TEXT,message TEXT,ts_emitted TEXT)','CREATE INDEX chat_event_stream_ts_idx ON public__chat_event(stream_id,ts_emitted)','CREATE TABLE public__stream_collaborator(id TEXT PRIMARY KEY,stream_id TEXT,raw_name TEXT,matched_channel_id TEXT,external_streamer_id TEXT,review_status TEXT,confidence REAL,source TEXT,UNIQUE(stream_id,raw_name))','CREATE INDEX chip_stream_idx ON public__stream_collaborator(stream_id)','CREATE TABLE public__external_streamer(id TEXT PRIMARY KEY,raw_name TEXT,display_name TEXT,platform_handle TEXT,platform TEXT,review_status TEXT)'])await db.prepare(sql).run();for(const row of correctionToolSchemaStatements)await db.prepare((row.id==='correction-tool-apply'?baselineCorrection:row.sql).replaceAll(clock,localClock)).run();await db.prepare('INSERT INTO fixture_clock VALUES(?)').bind(now).run();await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(identity.snapshotId,identity.catalogHash).run();await db.prepare("INSERT INTO public__channel VALUES(?,?,1,'approved')").bind(uuid(2),'Host').run();
  const bind=(sql,params=[])=>db.prepare(sql.replaceAll(clock,localClock).replaceAll(clock.replaceAll("'","''"),localClock.replaceAll("'","''"))).bind(...params.map(v=>typeof v==='string'?v.replaceAll(clock,localClock):v));const apply=phase=>db.batch(phase.map(r=>bind(r.sql,r.params)));const rows=async(sql,params=[])=>(await bind(sql,params).all()).results;const binding={prepare:sql=>bind(sql),batch:list=>db.batch(list)};
  const plan=buildClaudeReviewerV0Schema(identity),install=async()=>{await apply(plan.preflight);for(const frame of plan.installFrames)await apply(frame.statements);return JSON.parse((await apply(plan.readiness)).at(-1).results[0].wire);};const enable=()=>db.prepare("UPDATE app_review_worker_control SET enabled=1,worker_id=?,generation=?,source_hash=? WHERE role='batch'").bind(authority.workerId,authority.generation,authority.sourceHash).run();const lifecycle=()=>modules.createClaudeReviewLifecycle(binding,{enabled:true,authority,identity}),budget=()=>modules.createClaudeReviewBudget(binding,{enabled:true,authority,authorityKind:'lifecycle-v0'}),health=()=>modules.createClaudeReviewHealth(binding,{enabled:true,authority});
  const seed=async()=>{await db.prepare("INSERT INTO public__stream(id,channel_id,title,description,status,is_hidden,scheduled_start_at)VALUES(?,?,?,?,'scheduled',0,?)").bind(uuid(10),uuid(2),'Title','Description',new Date(now+3600000).toISOString()).run();await db.prepare('UPDATE app_correction_revision SET host_revision=? WHERE stream_id=?').bind('d'.repeat(32),uuid(10)).run();};return{db,plan,apply,applyNative:phase=>db.batch(phase.map(r=>db.prepare(r.sql).bind(...r.params))),rows,install,enable,lifecycle,budget,health,seed,close:async()=>{await mf.dispose();rmSync(dir,{recursive:true,force:true});}};
 }catch(e){await mf?.dispose();rmSync(dir,{recursive:true,force:true});throw e;}
}
test('actual local v0 schema is source-bound OFF, composes lifecycle budget health and reapplies without data loss',{timeout:30000},async()=>{
 const f=await fixture();try{assert.ok(f.plan.installFrames.length<=8);for(const phase of[f.plan.preflight,f.plan.install,f.plan.readiness]){assert.ok(phase.length<=100);assert.ok(Buffer.byteLength(JSON.stringify(phase.map(({sql,params=[]})=>({sql,params}))))<=131072);}const installed=await f.install();assert.equal(validateClaudeReviewerV0Readiness(f.plan,installed),true);assert.equal((await f.rows('SELECT enabled FROM app_review_worker_control'))[0].enabled,0);await f.enable();await f.seed();const lifecycle=f.lifecycle(),budget=f.budget(),health=f.health(),original={logicalRunId:uuid(100),runId:uuid(101),ownerId:uuid(102),deadlineMs:now+240000};assert.equal((await budget.beginRun({runId:original.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:original.deadlineMs,sourceHash:authority.sourceHash})).status,'admitted');assert.equal((await lifecycle.claim(original)).status,'claimed');const reservation=await budget.reserve({attemptId:uuid(110),runId:original.logicalRunId,kernelRunId:original.runId,ownerId:original.ownerId,role:'batch',...authority,requestHash:'e'.repeat(64),requestBytes:1024,imageCount:0,imageBytes:0,imageHash:'f'.repeat(64),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:original.deadlineMs});assert.equal(reservation.status,'admitted');assert.equal((await budget.settle(reservation,{input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}})).status,'settled');assert.equal((await lifecycle.recordCase(original,{streamId:uuid(10),phase:'scheduled',hostRevision:'d'.repeat(32),outcome:'complete',reason:'fixture_reviewed',report:'{"complete":true}'})).status,'recorded');assert.equal((await lifecycle.finish(original,{outcome:'known'})).status,'recorded');assert.equal((await health.observe({runId:original.logicalRunId,outcome:'ok',reason:'ok'})).status,'observed');assert.equal((await budget.endRun({runId:original.logicalRunId,outcome:'known'})).status,'ended');await lifecycle.close();await health.close();await budget.close();const before=await f.rows('SELECT * FROM app_review_claude_lifecycle_cases');await f.db.prepare('UPDATE app_review_worker_control SET enabled=0').run();assert.equal(validateClaudeReviewerV0Readiness(f.plan,await f.install()),true);assert.deepEqual(await f.rows('SELECT * FROM app_review_claude_lifecycle_cases'),before);assert.equal((await f.rows('SELECT observations FROM app_review_claude_health'))[0].observations,1);
 }finally{await f.close();}
});
test('OFF consistency accepts two-header retirement metadata while keeping archive group bounds',{timeout:30000},async()=>{
 const f=await fixture();try{
  // Metadata-only setup precedes the immutable admission triggers. This tests
  // OFF installer consistency, not pilot/native custody or model qualification.
  const table=f.plan.definitions.find(d=>d.name==='app_review_claude_pilot_history');assert.ok(table);
  await f.apply([{sql:table.sql,params:[]}]);
  for(const kind of ['current-header','replay-header'])await f.db.prepare("INSERT INTO app_review_claude_pilot_history(retirement_hash,kind,row_key,body_json,created_ms)VALUES(?,?,'header',?,?)").bind('6'.repeat(64),kind,'{"fixture":"off_consistency_only"}',now).run();
  const ready=await f.install();assert.equal(ready.status,'ready');assert.equal(validateClaudeReviewerV0Readiness(f.plan,ready),true);
  assert.equal((await f.rows('SELECT count(*)n FROM app_review_claude_pilot_history'))[0].n,2);
  assert.equal(validateClaudeReviewerV0Readiness(f.plan,await f.install()),true);
 }finally{await f.close();}
});
test('OFF consistency rejects invalid retirement group cardinality',{timeout:30000},async()=>{
 for(const variant of ['no-header','duplicate-current','single-current-overflow','dual-overflow']){
  const f=await fixture();try{
   const table=f.plan.definitions.find(d=>d.name==='app_review_claude_pilot_history');await f.apply([{sql:table.sql,params:[]}]);
   const headers=variant==='no-header'?[]:variant==='duplicate-current'?['current-header','current-header']:variant==='dual-overflow'?['current-header','replay-header']:['current-header'];
   const scopes=variant==='no-header'?1:variant==='single-current-overflow'?19:variant==='dual-overflow'?179:0;
   let ordinal=0;for(const kind of [...headers,...Array(scopes).fill('current-scope')])await f.db.prepare("INSERT INTO app_review_claude_pilot_history(retirement_hash,kind,row_key,body_json,created_ms)VALUES(?,?,?,'{}',?)").bind('7'.repeat(64),kind,String(ordinal++),now).run();
   const ready=await f.install();assert.equal(ready.status,'held',variant);assert.equal(validateClaudeReviewerV0Readiness(f.plan,ready),false);
  }finally{await f.close();}
 }
});
test('raw production clock SQL installs and verifies every definition without fixture clock substitution',{timeout:30000},async()=>{
 const f=await fixture();try{await f.applyNative(f.plan.preflight);for(const frame of f.plan.installFrames)await f.applyNative(frame.statements);const receipt=JSON.parse((await f.applyNative(f.plan.readiness)).at(-1).results[0].wire);assert.equal(validateClaudeReviewerV0Readiness(f.plan,receipt),true);assert.equal((await f.rows('SELECT enabled FROM app_review_worker_control'))[0].enabled,0);}finally{await f.close();}
});
test('installation atomically replaces only the exact known correction trigger and preserves existing product rows',{timeout:30000},async()=>{
 const f=await fixture();try{await f.seed();await f.db.prepare("INSERT INTO public__external_streamer(id,review_status)VALUES(?,'approved')").bind(uuid(30)).run();await f.db.prepare("INSERT INTO public__stream_collaborator(id,stream_id,raw_name,external_streamer_id,review_status,confidence,source)VALUES(?,?,'Guest',?,'approved',0.7,'original')").bind(uuid(31),uuid(10),uuid(30)).run();const before=await f.rows('SELECT * FROM public__stream_collaborator'),other=await f.rows("SELECT name,sql FROM sqlite_schema WHERE name LIKE 'app_correction_%' AND name<>'app_correction_tool_apply' ORDER BY name");assert.equal((await f.rows("SELECT sql FROM sqlite_schema WHERE name='app_correction_tool_apply'"))[0].sql,baselineCorrection.replaceAll(clock,localClock));await f.install();assert.equal((await f.rows("SELECT sql FROM sqlite_schema WHERE name='app_correction_tool_apply'"))[0].sql,f.plan.definitions.find(x=>x.name==='app_correction_tool_apply').restSql.replaceAll(clock,localClock));assert.deepEqual(await f.rows('SELECT * FROM public__stream_collaborator'),before);assert.deepEqual(await f.rows("SELECT name,sql FROM sqlite_schema WHERE name LIKE 'app_correction_%' AND name<>'app_correction_tool_apply' ORDER BY name"),other);await f.install();assert.deepEqual(await f.rows('SELECT * FROM public__stream_collaborator'),before);
 }finally{await f.close();}
});
test('unknown correction definition refuses preflight and in-frame replacement without partial sidecars',{timeout:30000},async()=>{
 const f=await fixture();try{await f.db.prepare('DROP TRIGGER app_correction_tool_apply').run();await f.db.prepare('CREATE TRIGGER app_correction_tool_apply AFTER INSERT ON app_correction_tool BEGIN SELECT 1;END').run();const before=await f.rows('SELECT name,sql FROM sqlite_schema ORDER BY name');await assert.rejects(()=>f.apply(f.plan.preflight));await assert.rejects(()=>f.apply(f.plan.install));assert.deepEqual(await f.rows('SELECT name,sql FROM sqlite_schema ORDER BY name'),before);
 }finally{await f.close();}
});
test('wrong import, changed existing definition and unlisted trigger refuse before adding private objects',{timeout:30000},async()=>{
 for(const change of['import','definition','trigger']){const f=await fixture();try{if(change==='import')await f.db.prepare("UPDATE _d1_import_state SET catalog_hash='wrong'").run();if(change==='definition')await f.db.prepare('CREATE TABLE app_review_worker_control(role TEXT)').run();if(change==='trigger'){await f.install();await f.db.prepare('CREATE TRIGGER unexpected_v0_writer AFTER UPDATE ON app_review_worker_control BEGIN SELECT 1;END').run();}const before=await f.rows('SELECT name,sql FROM sqlite_master ORDER BY name');await assert.rejects(()=>f.apply(f.plan.preflight));assert.deepEqual(await f.rows('SELECT name,sql FROM sqlite_master ORDER BY name'),before);}finally{await f.close();}}
});
test('readiness holds unresolved originals without replay, and rejects malformed identity/certificates',{timeout:30000},async()=>{
 const f=await fixture();try{await f.install();await f.enable();await f.seed();const b=f.budget(),l=f.lifecycle(),original={logicalRunId:uuid(100),runId:uuid(101),ownerId:uuid(102),deadlineMs:now+240000};await b.beginRun({runId:original.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:original.deadlineMs,sourceHash:authority.sourceHash});await l.claim(original);await l.finish(original,{outcome:'unknown'});await b.endRun({runId:original.logicalRunId,outcome:'unknown'});await l.close();await b.close();await f.db.prepare('UPDATE app_review_worker_control SET enabled=0').run();const before=await f.rows('SELECT * FROM app_review_claude_lifecycle_runs');const receipt=await f.install();assert.equal(receipt.status,'held');assert.equal(validateClaudeReviewerV0Readiness(f.plan,receipt),false);assert.deepEqual(await f.rows('SELECT * FROM app_review_claude_lifecycle_runs'),before);assert.equal(validateClaudeReviewerV0Readiness(f.plan,{...receipt,status:'ready',unknown_runs:0}),false);let called=0;assert.throws(()=>buildClaudeReviewerV0Schema({get snapshotId(){called++;return'fixture';},catalogHash:identity.catalogHash}));assert.equal(called,0);assert.throws(()=>buildClaudeReviewerV0Schema({...identity,sql:'DROP TABLE public__stream'}));
 }finally{await f.close();}
});
test('exact previous lifecycle/budget definitions upgrade in place with product and obligation history retained',{timeout:30000},async()=>{
 const f=await fixture();try{
  for(const row of [...claudeReviewerLifecycleSchemaStatements,...buildClaudeReviewerBudgetSchema('lifecycle-v0'),...claudeReviewerHealthSchemaStatements])await f.apply([{...row,sql:/^CREATE /.test(row.sql)?row.sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /,'CREATE $1 IF NOT EXISTS '):row.sql+' ON CONFLICT DO NOTHING'}]);
  await f.seed();const before=await f.rows('SELECT * FROM public__stream'),cases=await f.rows('SELECT * FROM app_review_claude_lifecycle_cases');
  assert.equal(validateClaudeReviewerV0Readiness(f.plan,await f.install()),true);
  assert.deepEqual(await f.rows('SELECT * FROM public__stream'),before);assert.deepEqual(await f.rows('SELECT * FROM app_review_claude_lifecycle_cases'),cases);
  assert.equal((await f.rows('SELECT count(*) n FROM app_review_claude_replay_state'))[0].n,0);
 }finally{await f.close();}
});
test('exact reviewed76 acceptance replay definitions upgrade without losing product or native debt',{timeout:30000},async()=>{
 const f=await fixture();try{
  const replay=claudeReviewerReplaySchemaStatements.filter(r=>!/^DROP /.test(r.sql)),acceptance=claudeReviewerAcceptanceSchemaStatements.filter(r=>!/^DROP /.test(r.sql));
  const replacements=new Map([...replay,...acceptance].filter(r=>/^claude-lifecycle-capture-/.test(r.id)).map(r=>[r.id,r]));
  const rows=[...claudeReviewerLifecycleSchemaStatements.map(r=>replacements.get(r.id)??r),...deriveClaudeReplayRetainedBudgetSchema(buildClaudeReviewerBudgetSchema('lifecycle-v0')),...claudeReviewerHealthSchemaStatements,...claudeCorrectionAuthoritySchemaStatements,{id:'correction-tool-apply',sql:currentCorrection},...replay.filter(r=>!replacements.has(r.id)),...acceptance.filter(r=>!replacements.has(r.id))];
  assert.equal(createHash('sha256').update(JSON.stringify(rows)).digest('hex'),'0e8e1bfca75de15d8575c43eb394cc0e4fc681e39ffe27617f9de7d8ab9aa0f7');
  await f.db.prepare('DROP TRIGGER app_correction_tool_apply').run();
  for(const r of rows)await f.apply([{...r,sql:/^CREATE /.test(r.sql)?r.sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /,'CREATE $1 IF NOT EXISTS '):r.sql+' ON CONFLICT DO NOTHING'}]);
  await f.seed();const product=await f.rows('SELECT * FROM public__stream'),accounting=await f.rows('SELECT * FROM app_review_claude_state');
  assert.equal(validateClaudeReviewerV0Readiness(f.plan,await f.install()),true);
  assert.deepEqual(await f.rows('SELECT * FROM public__stream'),product);assert.deepEqual(await f.rows('SELECT * FROM app_review_claude_state'),accounting);
  assert.equal((await f.rows('SELECT count(*)n FROM app_review_claude_pilot_history'))[0].n,0);
  assert.equal(validateClaudeReviewerV0Readiness(f.plan,await f.install()),true);
 }finally{await f.close();}
});
test('a retained loading replay excludes ordinary enrollment while public stream changes remain available',{timeout:30000},async()=>{
 const f=await fixture();try{
  await f.install();const mapping=Array.from({length:40},(_,ordinal)=>({ordinal,caseId:uuid(10000+ordinal),sourceReceiptHash:'1'.repeat(64),goldReceiptHash:'2'.repeat(64),logicalRunId:uuid(20000+ordinal),kernelRunId:uuid(30000+ordinal),ownerId:uuid(40000+ordinal),attemptId:uuid(50000+ordinal)})),context={cohortHash:createHash('sha256').update(JSON.stringify(mapping.map(x=>x.caseId))).digest('hex'),manifestHash:'3'.repeat(64),commit:'4'.repeat(40),profileHash:'5'.repeat(64),schemaHash:f.plan.schemaHash,...identity,...authority,deadlineMs:now+7200000};
  await f.apply(buildClaudeReplayPrepareProgram({context,mapping}));await f.seed();
  assert.equal((await f.rows('SELECT title FROM public__stream WHERE id=?',[uuid(10)]))[0].title,'Title');
  assert.equal((await f.rows('SELECT count(*) n FROM app_review_claude_lifecycle_cases'))[0].n,0);
  await f.enable();const original={logicalRunId:uuid(100),runId:uuid(101),ownerId:uuid(102),deadlineMs:now+240000},b=f.budget(),l=f.lifecycle();
  assert.equal((await b.beginRun({runId:original.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:original.deadlineMs,sourceHash:authority.sourceHash})).status,'unknown');
  assert.equal((await l.claim(original)).status,'unknown');await l.close();await b.close();
  assert.equal((await f.rows('SELECT count(*) n FROM app_review_claude_runs'))[0].n,0);
 }finally{await f.close();}
});

test('exact ac34 acceptance final trigger upgrades atomically while altered baselines refuse',{timeout:30000},async()=>{
 for(const variant of ['ac34','altered']){
  const f=await fixture();try{
   await f.install();await f.seed();const streams=await f.rows('SELECT * FROM public__stream'),control=await f.rows('SELECT * FROM app_review_worker_control'),cases=await f.rows('SELECT * FROM app_review_claude_lifecycle_cases');
   await f.db.prepare('DROP TRIGGER app_review_claude_acceptance_command_final').run();const original=baselineAcceptanceFinal.replaceAll(clock,localClock),supplied=variant==='ac34'?original:original.replace('OLD.started_ms+5000','OLD.started_ms+5001');await f.db.prepare(supplied).run();
   if(variant==='ac34'){
    assert.equal(validateClaudeReviewerV0Readiness(f.plan,await f.install()),true);const expected=f.plan.definitions.find(x=>x.name==='app_review_claude_acceptance_command_final').restSql.replaceAll(clock,localClock);assert.equal((await f.rows("SELECT sql FROM sqlite_schema WHERE name='app_review_claude_acceptance_command_final'"))[0].sql,expected);assert.notEqual(expected,original);
    const commands=f.plan.installFrames.flatMap(x=>x.statements),drop=commands.findIndex(x=>x.sql==='DROP TRIGGER IF EXISTS app_review_claude_acceptance_command_final');assert.ok(drop>=0);assert.equal(commands[drop+1].sql,f.plan.definitions.find(x=>x.name==='app_review_claude_acceptance_command_final').restSql);assert.ok(f.plan.installFrames.some(x=>x.statements.some(s=>s===commands[drop])&&x.statements.some(s=>s===commands[drop+1])));
   }else{await assert.rejects(f.install());assert.equal((await f.rows("SELECT sql FROM sqlite_schema WHERE name='app_review_claude_acceptance_command_final'"))[0].sql,supplied);}
   assert.deepEqual(await f.rows('SELECT * FROM public__stream'),streams);assert.deepEqual(await f.rows('SELECT * FROM app_review_worker_control'),control);assert.deepEqual(await f.rows('SELECT * FROM app_review_claude_lifecycle_cases'),cases);
  }finally{await f.close();}
 }
});

test('REST trigger CASE expressions are parenthesized and exact stored definitions remain guarded',{timeout:30000},async()=>{
 const f=await fixture();try{
  const triggers=f.plan.installFrames.flatMap(x=>x.statements).filter(x=>/^CREATE TRIGGER /.test(x.sql));
  assert.ok(triggers.length>40);
  const lifecycle=triggers.find(x=>x.sql.includes('app_review_claude_lifecycle_command_guard '));
  assert.match(lifecycle.sql,/SELECT \(CASE /,'D1 REST rejects the unparenthesized trigger CASE even though local SQLite accepts it');
  await f.install();
  for(const row of triggers){
   const name=/^CREATE TRIGGER (?:IF NOT EXISTS )?([a-z0-9_]+)/.exec(row.sql)[1];
   assert.equal((await f.rows('SELECT sql FROM sqlite_schema WHERE name=?',[name]))[0].sql,row.sql.replace('CREATE TRIGGER IF NOT EXISTS ','CREATE TRIGGER ').replaceAll(clock,localClock));
  }
  const name='app_review_claude_lifecycle_command_guard';
  const prior=(await f.rows('SELECT sql FROM sqlite_schema WHERE name=?',[name]))[0].sql;
  await f.db.prepare('DROP TRIGGER '+name).run();
  await f.db.prepare(prior.replace('claude_lifecycle_finish_denied','changed_guard')).run();
  await assert.rejects(()=>f.apply(f.plan.preflight));
 }finally{await f.close();}
});

test('the maximum accepted import identity still fits every D1 frame',()=>{
 const plan=buildClaudeReviewerV0Schema({snapshotId:'x'.repeat(128),catalogHash:'f'.repeat(64)});
 for(const statements of[plan.preflight,...plan.installFrames.map(x=>x.statements),plan.readiness])assert.ok(Buffer.byteLength(JSON.stringify({mode:'batch',statements:statements.map(({sql,params})=>({sql,params}))}))<=131072);
});
