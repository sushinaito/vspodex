import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {buildSchema} from './schema.mjs';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
import {buildCorrectionEndedScopeUpgrade} from './correction-ended-scope-upgrade.mjs';
import {buildCorrectionRejectionUpgrade,correctionRejectionInstalled} from './correction-rejection-upgrade.mjs';

// The one-time production upgrade that lets a pure rejection (an existing chip,
// unchanged links, review_status -> rejected) through the collaborator trigger.
// Production holds the seven-day ended-scope triggers (release #1473).
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const upgrade=buildCorrectionRejectionUpgrade();

async function database(){
 const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'pure-rejection',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'pure-rejection-local'}}]}),telemetry:{enabled:false}});
 const d1=await mf.getD1Database('DB');
 for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
 // Production today: the v0 installer's case-compatible legacy tool trigger, then the ended-scope upgrade.
 const ended=buildCorrectionEndedScopeUpgrade(),apply=ended.triggers.find(t=>t.name==='app_correction_tool_apply');
 await d1.batch([d1.prepare('DROP TRIGGER app_correction_tool_apply'),d1.prepare(d1TriggerCaseCompatibility(apply.previous[0]).sql)]);
 await d1.batch(ended.statements.map(sql=>d1.prepare(sql)));
 return {mf,d1};
}
const installed=async d1=>(await d1.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'app_correction_%' ORDER BY name").all()).results;
const run=(d1,statements)=>d1.batch(statements.map(sql=>d1.prepare(sql)));

test('the pure-rejection upgrade replaces exactly the collaborator apply trigger and verifies itself',async()=>{
 assert.deepEqual(upgrade.triggers.map(t=>t.name),['app_correction_tool_apply']);
 const [t]=upgrade.triggers;
 assert.match(t.next,/status='ended'/);
 assert.notEqual(t.next,t.previous[0]);
 assert.equal(t.previous[0],buildCorrectionEndedScopeUpgrade().triggers.find(x=>x.name==='app_correction_tool_apply').next);
 assert.equal(upgrade.file,upgrade.statements.map(s=>s+';').join('\n')+'\n');
 const {mf,d1}=await database();
 try{
  const before=await installed(d1);
  assert.equal(correctionRejectionInstalled(upgrade,(await d1.prepare(upgrade.readback).all()).results[0]),false);
  await run(d1,upgrade.statements);
  assert.equal(correctionRejectionInstalled(upgrade,(await d1.prepare(upgrade.readback).all()).results[0]),true);
  const after=await installed(d1);
  // Only the collaborator apply trigger changed.
  assert.deepEqual(after.filter(r=>r.name!=='app_correction_tool_apply'),before.filter(r=>r.name!=='app_correction_tool_apply'));
  // A second application is refused by the guard and changes nothing.
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await installed(d1),after);
 }finally{await mf.dispose();}
});

test('a trigger that differs from the released text, or an in-flight command, refuses the whole upgrade',async()=>{
 const {mf,d1}=await database();
 try{
  const before=await installed(d1);
  const [t]=upgrade.triggers;
  await d1.batch([d1.prepare('DROP TRIGGER app_correction_tool_apply'),d1.prepare(t.previous[0].replace(' BEGIN',' BEGIN '))]);
  const tampered=await installed(d1);
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await installed(d1),tampered);
  await d1.batch([d1.prepare('DROP TRIGGER app_correction_tool_apply'),d1.prepare(t.previous[0])]);
  assert.deepEqual(await installed(d1),before);
  // A structurally valid event command for a missing host settles to out_of_scope
  // and stays until its finish statement: an in-flight command.
  const request=JSON.stringify({reason:'fixture',event:{id:'bbbbbbbb-0000-4000-8000-000000000001',slug:'inflight',title:'In flight',event_tag:'InflightT1',detection_method:'collab_overlap',starts_at:null,ends_at:null},members:[{stream_id:'bbbbbbbb-0000-4000-8000-000000000002',expected_event_id:null,expected_added_reason:null,expected_added_at:null}]});
  await d1.prepare("INSERT INTO app_correction_event(id,request,started_ms)VALUES(1,?,CAST(unixepoch('subsec')*1000 AS INTEGER))").bind(request).run();
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await installed(d1),before);
 }finally{await mf.dispose();}
});
