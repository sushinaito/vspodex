// The readiness ledger resolves every source behaviour the schema compiler
// cannot express directly. These tests keep the ledger honest: each resolution
// names evidence that exists, is pinned to the source definition it was checked
// against, and reopens when that definition drifts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {buildSchema} from './schema.mjs';
import {RESOLUTIONS,itemKey,applyReadinessLedger} from './readiness-ledger.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const clone=value=>JSON.parse(JSON.stringify(value));
const KINDS=new Set(['ported','superseded','not-applicable','accepted','attested']);

test('no item remains open once the ledger is applied: the runtime is ready',()=>{
  const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
  assert.deepEqual(plan.pending.map(itemKey),[]);
  assert.equal(plan.runtimeReady,true);
  assert.ok(plan.resolved.length>=171,`resolved ${plan.resolved.length}`);
  const strict=buildSchema(catalog);
  assert.equal(strict.runtimeReady,true);assert.deepEqual(strict.pending,[]);
  assert.deepEqual(strict.statements.map(s=>s.sql),plan.statements.map(s=>s.sql),'the strict and local schemas are the same statements');
});

test('the Auth boundary is an owner-accepted decision backed by the runbook, tests and attestation',()=>{
  const plan=buildSchema(catalog);
  const auth=plan.resolved.find(r=>r.key==='auth-boundary');
  assert.ok(auth,'auth-boundary resolved');assert.equal(auth.resolution,'accepted');
  const entry=RESOLUTIONS.find(r=>r.key==='auth-boundary');
  for(const path of ['docs/runbook-account-deletion.md','docs/runbook-d1-auth-identity.md','docs/d1-migration-attestations.md','scripts/d1-migration/auth-identity-delete.test.mjs','scripts/d1-migration/auth-identity-reconcile.test.mjs','scripts/d1-migration/copy-orphans.test.mjs'])assert.ok(entry.evidence.includes(path),'evidence '+path);
  assert.match(entry.note,/D1 first/);assert.match(entry.note,/orphan/i);
  const attestation=readFileSync(root+'docs/d1-migration-attestations.md','utf8');
  assert.match(attestation,/2026-10-01/);assert.match(attestation,/258/);assert.match(attestation,/261/);
  assert.doesNotMatch(attestation,/## Still open[\s\S]*Auth boundary/,'the Auth boundary is no longer listed as open');
});

// As of 2026-10-03 nobody has decided 0118's five native differences or
// reported them to the owner, so the attestation must not read as approval:
// a reviewer or release gate could merge or cut over on it. When the decision
// is made, record it in the 0118 section with where it was recorded, and
// update this test in the same change.
test('0118\'s native differences carry the coordinator decision reported to the owner',()=>{
  const attestation=readFileSync(root+'docs/d1-migration-attestations.md','utf8');
  const section=attestation.match(/\n## CR Cup scheduled discovery \(migration 0118\)[^\n]*\n[\s\S]*?(?=\n## )/)?.[0];
  assert.ok(section,'the 0118 section');
  assert.match(section,/^Decision \(coordinator, 2026-10-03, reported to the owner\):/m,'0118 records the decision');
  assert.doesNotMatch(section,/Decision pending/,'0118 no longer says pending');
  assert.match(section,/accepted deviation above, extended to 0118/,'item 5 is the accepted deviation extended to 0118');
  // The subtest that pins item 5 is named the same way, and the section cites that name.
  const pin='accepted deviation, clock resolution (0118)';
  assert.ok(section.includes(`"${pin}: …"`),'the 0118 section cites the item-5 subtest');
  const suite=readFileSync(root+'scripts/d1-migration/web-external-live.test.mjs','utf8');
  assert.ok(suite.includes(`t.test('${pin}:`),'web-external-live names the item-5 subtest');
  assert.ok(!suite.includes('deviation pending decision, clock resolution (0118)'),'web-external-live no longer calls 0118 pending');
  const clock=attestation.match(/\n### 3\. Clock resolution\n[\s\S]*?(?=\n### )/)?.[0];
  assert.ok(clock,'the clock-resolution section');
  assert.match(clock,/it also covers migration 0118/,'the accepted deviation covers 0118');
  const earlier=attestation.match(/\n## CR Cup cup-start window \(migration 0117\)[^\n]*\n[\s\S]*?(?=\n## )/)?.[0];
  assert.ok(earlier,'the 0117 section');
  assert.match(earlier,/item 6's deviation is extended there/,'0117 points to the extension');
});

test('every resolution names a known kind and evidence that exists in the repository',()=>{
  const keys=new Set();
  for(const r of RESOLUTIONS) {
    assert.ok(!keys.has(r.key),'duplicate ledger key '+r.key);keys.add(r.key);
    assert.ok(KINDS.has(r.resolution),r.key+': '+r.resolution);
    assert.ok(Array.isArray(r.evidence)&&r.evidence.length>0,r.key+' has no evidence');
    for(const path of r.evidence)assert.ok(existsSync(root+path),`${r.key}: missing evidence ${path}`);
    if(r.resolution!=='ported')assert.ok(typeof r.note==='string'&&r.note.length>20,r.key+' needs a note explaining the decision');
  }
});

test('a ported function or trigger is exercised by name in at least one evidence test',()=>{
  for(const r of RESOLUTIONS.filter(r=>r.resolution==='ported'&&/^(function|trigger|constraint-trigger):/.test(r.key))) {
    const name=r.name??r.key.replace(/^[a-z-]+:/,'').replace(/\(.*$/,'').split('.').pop();
    const tests=r.evidence.filter(p=>p.endsWith('.test.mjs'));
    assert.ok(tests.length,r.key+' has no test evidence');
    assert.ok(tests.some(p=>readFileSync(root+p,'utf8').includes(name)),`${r.key}: no evidence test mentions ${name}`);
  }
});

test('ledger entries still match a pending source item (no stale entries)',()=>{
  const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
  const live=new Set(plan.resolved.map(r=>r.key));
  for(const r of RESOLUTIONS)assert.ok(live.has(r.key),'stale ledger entry '+r.key);
});

test('a changed source definition reopens its item; an unknown one stays open',()=>{
  const drifted=clone(catalog);
  const fn=drifted.functions.find(f=>f.name==='mlingo_get');fn.definitionMd5='0'.repeat(32);
  drifted.functions.push({...clone(fn),name:'brand_new_function',definitionMd5:'1'.repeat(32)});
  const plan=buildSchema(drifted,{allowIncompleteForLocalTests:true});
  const open=plan.pending.map(itemKey);
  assert.ok(open.includes('function:public.mlingo_get(p_code text)'));
  assert.ok(open.some(k=>k.startsWith('function:public.brand_new_function(')));
  assert.match(plan.pending.find(p=>itemKey(p)==='function:public.mlingo_get(p_code text)').ledger,/drift/);
  // Ported functions are also fingerprinted by their own port, which refuses outright.
  const ported=clone(catalog);ported.functions.find(f=>f.name==='admit_grok_correction').definitionMd5='0'.repeat(32);
  assert.throws(()=>buildSchema(ported,{allowIncompleteForLocalTests:true}),/drift/);
});

test('a trigger enablement change alone reopens its resolution',()=>{
  // The Grok webhook triggers are not-applicable only because they are disabled ('D').
  const enabled=clone(catalog);
  for(const t of enabled.tables.find(x=>x.name==='stream').triggers)if(t.name.startsWith('trg_notify_grok_second_pass_'))t.enabled='O';
  const plan=buildSchema(enabled,{allowIncompleteForLocalTests:true});
  assert.deepEqual(plan.pending.map(itemKey).filter(k=>k.includes('trg_notify_grok')).sort(),
    ['trigger:public.stream.trg_notify_grok_second_pass_ins','trigger:public.stream.trg_notify_grok_second_pass_upd']);
  assert.equal(plan.runtimeReady,false);
  // A ported trigger that the source disables no longer matches its port either.
  const disabled=clone(catalog);
  disabled.tables.find(x=>x.name==='stream').triggers.find(t=>t.name==='cursor_review_live_insert').enabled='D';
  assert.ok(buildSchema(disabled,{allowIncompleteForLocalTests:true}).pending.map(itemKey).includes('trigger:public.stream.cursor_review_live_insert'));
});

test('applying the ledger never mutates or drops unknown items',()=>{
  const items=[{kind:'function',schema:'public',name:'x',arguments:'',definitionMd5:'2'.repeat(32)},{kind:'mystery'}];
  const out=applyReadinessLedger(clone(items));
  assert.equal(out.open.length,2);assert.equal(out.resolved.length,0);
});

test('the case-insensitive clip handle uniqueness is emitted as a real D1 index',()=>{
  const plan=buildSchema(catalog,{allowIncompleteForLocalTests:true});
  const index=plan.statements.find(s=>s.id==='public.clip_channel.clip_channel_handle_unique');
  assert.ok(index,'index statement missing');
  assert.match(index.sql,/CREATE UNIQUE INDEX .* \(platform,lower\(platform_handle\)\) WHERE \(platform_handle IS NOT NULL\)/);
});
