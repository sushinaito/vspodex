import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs';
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
import {claudeReviewerRetireCurrentSchemaStatements} from './claude-reviewer-retire-current-schema.mjs';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
const upgradeURL=new URL('./claude-reviewer-retirement-upgrade.mjs',import.meta.url),upgrade=existsSync(upgradeURL)?await import(upgradeURL):undefined;
async function fixture(){
 const dir=mkdtempSync(tmpdir()+'/claude-v0-schema-');let mf;try{
  const built=await tools('esbuild').build({stdin:{contents:`export{createClaudeReviewLifecycle}from'${root}apps/worker/src/review/claude-review-lifecycle.ts';export{createClaudeReviewBudget}from'${root}apps/worker/src/review/claude-review-budget.ts';export{createClaudeReviewHealth}from'${root}apps/worker/src/review/claude-review-health.ts';`,resolveDir:root,sourcefile:'owned-composed-schema-fixture.ts'},bundle:true,write:false,format:'esm',platform:'node'});writeFileSync(dir+'/store.mjs',built.outputFiles[0].text);const modules=await import(pathToFileURL(dir+'/store.mjs')),{Miniflare,convertV4MiniflareOptions}=tools('miniflare');mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'claude-v0',modules:true,script:'export default{fetch(){return new Response("local only")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'v0'}}]}),telemetry:{enabled:false}});const db=await mf.getD1Database('DB');
  for(const sql of ['CREATE TABLE fixture_clock(ms INTEGER)','CREATE TABLE _d1_import_state(id INTEGER,snapshot_id TEXT,catalog_hash TEXT)','CREATE TABLE public__channel(id TEXT PRIMARY KEY,display_name TEXT,is_active INTEGER,review_status TEXT)','CREATE TABLE public__stream(id TEXT PRIMARY KEY,channel_id TEXT,title TEXT,description TEXT,status TEXT,is_hidden INTEGER,scheduled_start_at TEXT,actual_start_at TEXT,actual_end_at TEXT,thumbnail_url TEXT)','CREATE TABLE public__stream_event(id TEXT PRIMARY KEY)','CREATE TABLE public__stream_event_stream(stream_id TEXT PRIMARY KEY,event_id TEXT,added_reason TEXT,added_at TEXT)','CREATE TABLE public__stream_classification(stream_id TEXT PRIMARY KEY,stream_type TEXT,game_canonical TEXT,resolved_topic_slug TEXT,confidence REAL,model TEXT,raw_json TEXT,classified_at TEXT)','CREATE TABLE public__chat_event(id TEXT PRIMARY KEY,stream_id TEXT,author_display_name TEXT,author_channel_uuid TEXT,message TEXT,ts_emitted TEXT)','CREATE INDEX chat_event_stream_ts_idx ON public__chat_event(stream_id,ts_emitted)','CREATE TABLE public__stream_collaborator(id TEXT PRIMARY KEY,stream_id TEXT,raw_name TEXT,matched_channel_id TEXT,external_streamer_id TEXT,review_status TEXT,confidence REAL,source TEXT,UNIQUE(stream_id,raw_name))','CREATE INDEX chip_stream_idx ON public__stream_collaborator(stream_id)','CREATE TABLE public__external_streamer(id TEXT PRIMARY KEY,raw_name TEXT,display_name TEXT,platform_handle TEXT,platform TEXT,review_status TEXT)'])await db.prepare(sql).run();for(const row of correctionToolSchemaStatements)await db.prepare((row.id==='correction-tool-apply'?baselineCorrection:row.sql).replaceAll(clock,localClock)).run();await db.prepare('INSERT INTO fixture_clock VALUES(?)').bind(now).run();await db.prepare('INSERT INTO _d1_import_state VALUES(1,?,?)').bind(identity.snapshotId,identity.catalogHash).run();await db.prepare("INSERT INTO public__channel VALUES(?,?,1,'approved')").bind(uuid(2),'Host').run();
  const bind=(sql,params=[])=>db.prepare(sql.replaceAll(clock,localClock).replaceAll(clock.replaceAll("'","''"),localClock.replaceAll("'","''"))).bind(...params.map(v=>typeof v==='string'?v.replaceAll(clock,localClock):v));const apply=phase=>db.batch(phase.map(r=>bind(r.sql,r.params)));const rows=async(sql,params=[])=>(await bind(sql,params).all()).results;const binding={prepare:sql=>bind(sql),batch:list=>db.batch(list)};
  const plan=buildClaudeReviewerV0Schema(identity),install=async()=>{await apply(plan.preflight);for(const frame of plan.installFrames)await apply(frame.statements);return JSON.parse((await apply(plan.readiness)).at(-1).results[0].wire);};const enable=()=>db.prepare("UPDATE app_review_worker_control SET enabled=1,worker_id=?,generation=?,source_hash=? WHERE role='batch'").bind(authority.workerId,authority.generation,authority.sourceHash).run();const lifecycle=()=>modules.createClaudeReviewLifecycle(binding,{enabled:true,authority,identity}),budget=()=>modules.createClaudeReviewBudget(binding,{enabled:true,authority,authorityKind:'lifecycle-v0'}),health=()=>modules.createClaudeReviewHealth(binding,{enabled:true,authority});
  const seed=async()=>{await db.prepare("INSERT INTO public__stream(id,channel_id,title,description,status,is_hidden,scheduled_start_at)VALUES(?,?,?,?,'scheduled',0,?)").bind(uuid(10),uuid(2),'Title','Description',new Date(now+3600000).toISOString()).run();await db.prepare('UPDATE app_correction_revision SET host_revision=? WHERE stream_id=?').bind('d'.repeat(32),uuid(10)).run();};return{db,plan,apply,applyNative:phase=>db.batch(phase.map(r=>db.prepare(r.sql).bind(...r.params))),rows,install,enable,lifecycle,budget,health,seed,close:async()=>{await mf.dispose();rmSync(dir,{recursive:true,force:true});}};
 }catch(e){await mf?.dispose();rmSync(dir,{recursive:true,force:true});throw e;}
}

const wireBytes=statements=>Buffer.byteLength(JSON.stringify({mode:'batch',statements:statements.map(({sql,params=[]})=>({sql,params}))}));
function plan(){
 if(upgrade)return upgrade.buildClaudeReviewerRetirementUpgrade(identity);
 const old=buildClaudeReviewerV0Schema(identity),ddl=claudeReviewerRetireCurrentSchemaStatements.map(r=>({sql:r.sql.startsWith('CREATE TRIGGER ')?d1TriggerCaseCompatibility(r.sql).sql:r.sql,params:[]}));
 return{preflight:[old.readiness[0]],install:[old.readiness[0],...ddl],readiness:[old.readiness[0]],schemaHash:old.schemaHash};
}
test('retirement upgrade fits one guarded atomic mutation frame and verifies the complete resulting schema',{timeout:30000},async()=>{
 const f=await fixture();try{
  await f.install();const p=plan();assert.ok(wireBytes(p.install)<=131072,'guarded upgrade exceeds native128KiB');
  assert.ok(p.install.length<=100);await f.apply(p.preflight);await f.apply(p.install);for(const frame of p.readinessFrames??[p.readiness]){assert.ok(wireBytes(frame)<=131072);await f.apply(frame);}
  assert.notEqual(p.schemaHash,f.plan.schemaHash);assert.ok((await f.rows("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'app_review_claude_retired_%'"))[0].n>0);
  await assert.rejects(f.apply(p.preflight));
 }finally{await f.close();}
});
test('upgrade preserves held model money, counters and all original records and rolls back partial DDL',{timeout:30000},async()=>{
 const f=await fixture();try{
  await f.install();await f.enable();await f.seed();const b=f.budget(),l=f.lifecycle(),o={logicalRunId:uuid(100),runId:uuid(101),ownerId:uuid(102),deadlineMs:now+240000};
  assert.equal((await b.beginRun({runId:o.logicalRunId,role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:o.deadlineMs,sourceHash:authority.sourceHash})).status,'admitted');assert.equal((await l.claim(o)).status,'claimed');
  assert.equal((await b.reserve({attemptId:uuid(110),runId:o.logicalRunId,kernelRunId:o.runId,ownerId:o.ownerId,role:'batch',...authority,requestHash:'e'.repeat(64),requestBytes:100,imageCount:0,imageBytes:0,imageHash:'f'.repeat(64),maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:o.deadlineMs})).status,'admitted');
  await b.endRun({runId:o.logicalRunId,outcome:'unknown'});await b.close();await l.close();await f.rows('UPDATE app_review_worker_control SET enabled=0');
  const tables=['state','runs','attempts','lifecycle_runs','lifecycle_cases'],snapshot=()=>Promise.all(tables.map(t=>f.rows('SELECT * FROM app_review_claude_'+t))),before=await snapshot(),schemaBefore=await f.rows('SELECT name,sql FROM sqlite_schema ORDER BY name'),p=plan();
  await f.apply(p.preflight);await assert.rejects(f.apply([...p.install,{sql:"SELECT json('injected native failure')",params:[]}]))
  assert.deepEqual(await f.rows('SELECT name,sql FROM sqlite_schema ORDER BY name'),schemaBefore);assert.deepEqual(await snapshot(),before);
  await f.apply(p.install);for(const frame of p.readinessFrames??[p.readiness]){assert.ok(wireBytes(frame)<=131072);await f.apply(frame);}assert.deepEqual(await snapshot(),before);assert.equal(before[0][0].held_micro_usd,4040960);
 }finally{await f.close();}
});

test('stopped replay revision is one atomic OFF trigger upgrade with exact predecessor and complete readback',{timeout:30000},async()=>{
 const u=new URL('./claude-reviewer-stopped-replay-upgrade.mjs',import.meta.url);assert.ok(existsSync(u),'stopped replay upgrade missing');const {buildClaudeReviewerStoppedReplayUpgrade}=await import(u);
 const f=await fixture();try{await f.install();const old=plan();await f.apply(old.install);const next=buildClaudeReviewerStoppedReplayUpgrade(identity);assert.equal(next.previousHash,old.schemaHash);assert.equal(next.definitions.length,107);assert.ok(next.install.length<=100);assert.ok(wireBytes(next.install)<=131072);assert.ok(next.readinessFrames.every(frame=>wireBytes(frame)<=131072));
  for(const frame of next.preflightFrames)await f.apply(frame);const before=await f.rows("SELECT sql FROM sqlite_schema WHERE name='app_review_claude_pilot_replace_apply'");
  await assert.rejects(f.apply([...next.install,{sql:"SELECT json('forced local rollback')",params:[]}]));assert.deepEqual(await f.rows("SELECT sql FROM sqlite_schema WHERE name='app_review_claude_pilot_replace_apply'"),before);
  await f.enable();await assert.rejects(f.apply(next.install));await f.db.prepare('UPDATE app_review_worker_control SET enabled=0').run();await f.apply(next.install);for(const frame of next.readinessFrames)await f.apply(frame);await assert.rejects(f.apply(next.install));
  assert.equal((await f.rows('SELECT count(*) n FROM app_review_claude_pilot_history'))[0].n,0);
 }finally{await f.close();}
});
test('final transition upgrade is an atomic OFF revision of exact107 with full readback and rollback on failure',{timeout:60000},async()=>{
 const url=new URL('./claude-reviewer-final-upgrade.mjs',import.meta.url);assert.ok(existsSync(url),'final upgrade missing');const {buildClaudeReviewerFinalUpgrade}=await import(url),{buildClaudeReviewerStoppedReplayUpgrade}=await import('./claude-reviewer-stopped-replay-upgrade.mjs');
 const f=await fixture();try{await f.install();await f.apply(plan().install);await f.apply(buildClaudeReviewerStoppedReplayUpgrade(identity).install);const p=buildClaudeReviewerFinalUpgrade(identity);assert.equal(p.previousHash,'bd493e99bc3e27209a840077a072e4ed04c627418c19ff3e50d54149924e3189');assert.ok(p.definitions.length>107);
 const frames=[...p.preflightFrames,p.install,...p.readinessFrames];assert.ok(frames.every(frame=>frame.length<=100&&wireBytes(frame)<=131072));assert.ok(frames.reduce((n,frame)=>n+wireBytes(frame),0)<=1048576);
 for(const frame of p.preflightFrames)await f.apply(frame);const before=await f.rows('SELECT name,sql FROM sqlite_schema ORDER BY name');await assert.rejects(f.apply([...p.install,{sql:"SELECT json('forced rollback')",params:[]}]));assert.deepEqual(await f.rows('SELECT name,sql FROM sqlite_schema ORDER BY name'),before);
 await f.enable();await assert.rejects(f.apply(p.install));await f.rows('UPDATE app_review_worker_control SET enabled=0');await f.apply(p.install);for(const frame of p.readinessFrames)await f.apply(frame);await assert.rejects(f.apply(p.install));assert.equal((await f.rows('SELECT held_micro_usd FROM app_review_claude_state'))[0].held_micro_usd,0);
 }finally{await f.close();}
});
