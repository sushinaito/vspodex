import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {buildSchema} from './schema.mjs';
import {d1TriggerCaseCompatibility} from './d1-trigger-case-compat.mjs';
import {buildCorrectionEndedScopeUpgrade,correctionEndedScopeInstalled} from './correction-ended-scope-upgrade.mjs';

// The one-time production upgrade that lets the corrections writer review
// streams ended within seven days. Production holds the legacy triggers, the
// tool trigger in the REST case-compatible form the v0 installer wrote.
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const web=createRequire(new URL('../../apps/web/package.json',import.meta.url)),tools=createRequire(web.resolve('wrangler/package.json'));
const upgrade=buildCorrectionEndedScopeUpgrade();
const names=upgrade.triggers.map(t=>t.name);

async function database(){
 const {Miniflare,convertV4MiniflareOptions}=tools('miniflare');
 const mf=new Miniflare({...convertV4MiniflareOptions({cf:false,workers:[{name:'ended-scope',modules:true,script:'export default{fetch(){return new Response("offline")}}',compatibilityDate:'2026-09-01',d1Databases:{DB:'ended-scope-local'}}]}),telemetry:{enabled:false}});
 const d1=await mf.getD1Database('DB');
 for(const s of buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements)await d1.prepare(s.sql).run();
 const apply=upgrade.triggers.find(t=>t.name==='app_correction_tool_apply');
 await d1.batch([d1.prepare('DROP TRIGGER app_correction_tool_apply'),d1.prepare(d1TriggerCaseCompatibility(apply.previous[0]).sql)]);
 return {mf,d1};
}
const installed=async d1=>(await d1.prepare('SELECT name,sql FROM sqlite_master WHERE type=\'trigger\' AND name IN('+names.map(()=>'?').join(',')+') ORDER BY name').bind(...names).all()).results;
const run=(d1,statements)=>d1.batch(statements.map(sql=>d1.prepare(sql)));

test('the ended-scope upgrade replaces exactly the five reviewed triggers and verifies itself',async()=>{
 assert.deepEqual(names,['app_correction_tool_apply','app_correction_tool_finish','app_correction_classification_apply','app_correction_classification_finish','app_correction_event_apply']);
 for(const t of upgrade.triggers){assert.match(t.next,/status='ended'/);assert.ok(t.previous.every(p=>/status IN\('live','scheduled'\)|status NOT IN\('live','scheduled'\)/.test(p)));}
 assert.equal(upgrade.file,upgrade.statements.map(s=>s+';').join('\n')+'\n');
 const {mf,d1}=await database();
 try{
  assert.equal(correctionEndedScopeInstalled(upgrade,(await d1.prepare(upgrade.readback).all()).results[0]),false);
  await run(d1,upgrade.statements);
  assert.equal(correctionEndedScopeInstalled(upgrade,(await d1.prepare(upgrade.readback).all()).results[0]),true);
  const after=await installed(d1);
  // A second application is refused by the guard and changes nothing.
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await installed(d1),after);
 }finally{await mf.dispose();}
});

test('a trigger that differs from its reviewed text, or an in-flight command, refuses the whole upgrade',async()=>{
 const {mf,d1}=await database();
 try{
  const before=await installed(d1);
  const finish=upgrade.triggers.find(t=>t.name==='app_correction_tool_finish');
  await d1.batch([d1.prepare('DROP TRIGGER app_correction_tool_finish'),d1.prepare(finish.previous[0].replace(' BEGIN',' BEGIN '))]);
  const tampered=await installed(d1);
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await installed(d1),tampered);
  await d1.batch([d1.prepare('DROP TRIGGER app_correction_tool_finish'),d1.prepare(finish.previous[0])]);
  assert.deepEqual(await installed(d1),before);
  // A structurally valid event command for a missing host settles to out_of_scope
  // and stays until its finish statement: an in-flight command.
  const request=JSON.stringify({reason:'fixture',event:{id:'bbbbbbbb-0000-4000-8000-000000000001',slug:'inflight',title:'In flight',event_tag:'InflightT1',detection_method:'collab_overlap',starts_at:null,ends_at:null},members:[{stream_id:'bbbbbbbb-0000-4000-8000-000000000002',expected_event_id:null,expected_added_reason:null,expected_added_at:null}]});
  await d1.prepare("INSERT INTO app_correction_event(id,request,started_ms)VALUES(1,?,CAST(unixepoch('subsec')*1000 AS INTEGER))").bind(request).run();
  assert.deepEqual((await d1.prepare('SELECT status FROM app_correction_event').all()).results,[{status:'out_of_scope'}]);
  await assert.rejects(run(d1,upgrade.statements));
  assert.deepEqual(await installed(d1),before);
 }finally{await mf.dispose();}
});
