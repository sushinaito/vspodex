import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,chmodSync,symlinkSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {d1RuntimeManifest,freezeD1Runtime,installD1Runtime,d1RuntimeBootstrap,d1RuntimeFiles} from './automation-review-d1-runtime.mjs';
import {RUNTIME_PIN} from './automation-chatgpt-review.mjs';
import {runtimeManifest,installRuntime,participantNames} from './automation-review-runtime.mjs';
import {cursorClientFixture,CLIENT_TOKEN} from './test-helpers/cursor-client-fixture.mjs';
import {SCHEDULED_READ_TABLES} from '../packages/db/src/d1/scheduled-read-tables.ts';
import {CURSOR_READ_TABLES,CURSOR_READ_ENUMS} from '../packages/db/src/d1/cursor-read-tables.ts';
const repo=fileURLToPath(new URL('../',import.meta.url)),source=join(repo,'docs/automations/grok-second-pass'),draft=join(source,'d1');
const root=mkdtempSync(join(tmpdir(),'review-d1-runtime '));after(()=>rmSync(root,{recursive:true,force:true}));
const sha=b=>createHash('sha256').update(b).digest('hex'),pin=sha(d1RuntimeManifest()),release=join(source,'releases',pin);
const run=(file,input)=>execFileSync(process.execPath,[file],{input:JSON.stringify(input),encoding:'utf8',env:{PATH:process.env.PATH}});
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
test('frozen v2 includes complete clients and evidence and coexists with the actual legacy install',()=>{
 assert.equal(readFileSync(join(draft,'runtime-manifest.json'),'utf8'),d1RuntimeManifest());assert.equal(d1RuntimeManifest(release),d1RuntimeManifest());
 const result=freezeD1Runtime(join(root,'frozen'));assert.equal(result.directory,realpathSync(result.directory),'client entrypoints require the physical installation path');assert.equal(result.sha256,pin);assert.equal(d1RuntimeManifest(result.directory),d1RuntimeManifest());
 assert.deepEqual(Object.keys(JSON.parse(d1RuntimeManifest()).files),d1RuntimeFiles);
 const legacy='d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8',target=join(root,'coexisting');
 const old=installRuntime(join(source,'releases',legacy),target,legacy),next=installD1Runtime(release,target,pin);
 assert.equal(runtimeManifest(old.directory),readFileSync(join(source,'releases',legacy,'runtime-manifest.json'),'utf8'));assert.equal(d1RuntimeManifest(next.directory),d1RuntimeManifest());
 assert.equal(RUNTIME_PIN,legacy,'the shipped review driver still installs the compatible legacy runtime');
 for(const name of d1RuntimeFiles){
  assert.ok(!/\.(sql|py)$/.test(name));assert.ok(!name.includes('find-collaborators'));
  if(name.startsWith('client/'))assert.equal(readFileSync(join(next.directory,name),'utf8'),readFileSync(join(repo,'scripts',name.slice(7)),'utf8'));
  if(name.startsWith('evidence/'))assert.equal(readFileSync(join(next.directory,name),'utf8'),readFileSync(join(source,name),'utf8'));
 }
});
test('saved bootstrap verifies every byte before emitting both matching instruction documents',()=>{
 const home=join(root,'bootstrap'),installed=installD1Runtime(release,join(home,'.local/share/tsukimi-review'),pin);
 for(const kind of ['SWEEP','BATCH-LIVE']){
  const prompt=d1RuntimeBootstrap(pin,kind);assert.ok(Buffer.byteLength(prompt)<=6144,'saved prompt budget');
  const script=prompt.match(/<<'TSUKIMI_RUNTIME'\n([\s\S]+)\nTSUKIMI_RUNTIME/)[1].replace('join(homedir(),','join('+JSON.stringify(home)+',');
  const invoke=()=>execFileSync(process.execPath,['--input-type=module'],{input:script,encoding:'utf8',env:{PATH:process.env.PATH},stdio:['pipe','pipe','pipe']});
  const output=invoke(),receipt=JSON.parse(output.split('\n')[0]);
  assert.deepEqual(receipt,{runtime_manifest_sha256:pin,REVIEW_RUNTIME_DIR:installed.directory,prompt:kind+'.md',files:d1RuntimeFiles.length});
  const expected=['OPERATIONS.md',kind+'.md'].map(name=>readFileSync(join(release,name),'utf8').split('\n---\n').slice(1).join('\n---\n'));
  assert.equal(output.slice(output.indexOf('\n')+1),expected.join('\n\n')+'\n');
  const f=join(installed.directory,'client/automation-review-client.mjs'),before=readFileSync(f);chmodSync(f,0o644);writeFileSync(f,'tampered');
  assert.throws(invoke,e=>e.stdout===''&&/Runtime file mismatch/.test(e.stderr));writeFileSync(f,before);chmodSync(f,0o444);
 }
 assert.throws(()=>d1RuntimeBootstrap(pin,'LIVE'));assert.throws(()=>d1RuntimeBootstrap('0','SWEEP'));
});
test('wrong versions/pins,symlinks and changed installed bytes fail without replacement or fallback',()=>{
 assert.throws(()=>installD1Runtime(release,join(root,'wrong'),'0'.repeat(64)),/mismatch/);
 const legacy='d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8';assert.throws(()=>installD1Runtime(join(source,'releases',legacy),join(root,'wrong'),legacy),/mismatch|ENOENT/);
 const installed=installD1Runtime(release,join(root,'tamper'),pin),f=join(installed.directory,'evidence/coverage.mjs');
 chmodSync(f,0o644);writeFileSync(f,'modified');assert.throws(()=>installD1Runtime(release,join(root,'tamper'),pin),/changed/);assert.equal(readFileSync(f,'utf8'),'modified');
 rmSync(f);symlinkSync(join(source,'evidence/coverage.mjs'),f);assert.throws(()=>installD1Runtime(release,join(root,'tamper'),pin),/Invalid/);
});
test('isolated installed clients preserve fixed authority and local helpers need no checkout or database driver',async()=>{
 const installed=installD1Runtime(release,join(root,'isolated'),pin),received=[];
 const fixture=await cursorClientFixture(async(req,res)=>{
  const chunks=[];for await(const p of req)chunks.push(p);const value=JSON.parse(Buffer.concat(chunks));received.push({value,path:req.url,token:req.headers.authorization});
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({protocol:value.protocol,result:value.operation==='scope'?{stream_ids:[id(1)],observed_at:'2026-09-28T00:00:00.000000Z'}:{role:'cursor_batch_reviewer',mode:'report-only',ready:false}}));
 });
 try{
  const scheduled=join(installed.directory,'client/automation-scheduled-client.mjs'),batch=join(installed.directory,'client/automation-cursor-client.mjs'),q={protocol:'tsukimi-scheduled-review/v1',operation:'scope'};
  const out=await fixture.run(JSON.stringify(q),{nodeArgs:[scheduled],env:{SCHEDULED_REVIEW_URL:fixture.url.replace('/internal/cursor-review','/internal/scheduled-review'),SCHEDULED_REVIEW_TOKEN:CLIENT_TOKEN}});
  assert.equal(out.code,0,out.stderr);assert.deepEqual(JSON.parse(out.stdout).result.stream_ids,[id(1)]);
  const b={protocol:'tsukimi-cursor-review/v1',operation:'capabilities'},result=await fixture.run(JSON.stringify(b),{nodeArgs:[batch]});assert.equal(result.code,0,result.stderr);assert.equal(JSON.parse(result.stdout).result.ready,false);
  assert.deepEqual(received,[{value:q,path:'/internal/scheduled-review',token:'Bearer '+CLIENT_TOKEN},{value:b,path:'/internal/cursor-review',token:'Bearer '+CLIENT_TOKEN}]);
  for(const kind of ['scheduled','cursor']){
   const value={protocol:'tsukimi-'+kind+'-review/v1',operation:'party_recheck',stream_id:id(1),external_id:id(2),peer_id:id(3),...(kind==='scheduled'?{run_id:id(4)}:{batch_id:id(5),owner_id:id(4)})};
   const response=await fixture.run(JSON.stringify(value),{nodeArgs:[kind==='scheduled'?scheduled:batch],env:kind==='scheduled'?{SCHEDULED_REVIEW_URL:fixture.url.replace('/internal/cursor-review','/internal/scheduled-review'),SCHEDULED_REVIEW_TOKEN:CLIENT_TOKEN}:{}});
   assert.equal(response.code,0,response.stderr);assert.deepEqual(received.at(-1),{value,path:'/internal/'+kind+'-review',token:'Bearer '+CLIENT_TOKEN});
  }
  const rejected=await fixture.run(JSON.stringify(q),{nodeArgs:[batch]});assert.equal(rejected.code,2);assert.equal(received.length,4);
  const cover=JSON.parse(run(join(installed.directory,'evidence/coverage.mjs'),{mode:'scheduled',stream_ids:[],chunks:[]}));assert.equal(cover.status,'no_applicable_streams');
  const chip=JSON.parse(run(join(installed.directory,'evidence/daily-sync.mjs'),{operation:'assess-external-chips',now:'2026-09-28T00:00:00Z',checks:[{stream_id:id(1),external_streamer_id:id(2),identity_review_status:'approved',linked_row_count:1,observed_at:'2026-09-28T00:00:00Z',intent:'change_row_status'}]}));
  assert.equal(chip.decisions[0].actionable,false);assert.equal(existsSync(join(installed.directory,'node_modules')),false);
 }finally{await fixture.close();}
});
test('translation preserves editorial,research and complete-scope policies without legacy executable instructions',()=>{
 for(const kind of ['SWEEP','BATCH-LIVE']){
  const before=readFileSync(join(source,kind+'.md'),'utf8'),after=readFileSync(join(draft,kind+'.md'),'utf8');
  for(const [start,end]of [['### Shared findings v2','<!-- review-reliability:v1 -->'],['<!-- review-reliability:v1 -->','<!-- /review-reliability:v1 -->'],['### 2. Check collaborator coverage and thumbnails','<!-- cursor-evidence:v1 -->']]){
   const section=text=>text.slice(text.indexOf(start),text.indexOf(end));assert.ok(section(before).length>100);
   const translated=section(before).replace("Cursor's verified\n`evidence/party-recheck.sql` takes stream_id, peer_id and suspects containing\nexactly one external UUID; use it under the existing reviewer role and scope.\nGrok's bounded read must compute the same predicates.","Use the named party_recheck operation in OPERATIONS.md with stream_id, peer_id\nand external_id (exactly one approved external UUID), under this existing\nreviewer role and scope. Batch requests retain batch_id/owner_id; scheduled\nrequests use the same run_id as this sweep. A retained attempt failure or\nrun_budget_exhausted never authorizes another run UUID or retry.");
   assert.equal(section(after),translated,kind+start);
  }
  const coverage=text=>text.split('\n').find(p=>p.startsWith('Before finish, for batch use JSON '));assert.equal(coverage(after),coverage(before));
  assert.doesNotMatch(after,/DATABASE_URL|psql|\x60{3}sql|SET LOCAL|claim_batch\(|finish_batch\(|review_create_stream_event\(|twitch-live-upsert\.|find-collaborators\.mjs|party-recheck\.sql/);
  assert.match(after,/named party_recheck operation/);
 }
});

test('bundled schema matches the source-role read contracts without granting private tables',()=>{
 assert.deepEqual(JSON.parse(readFileSync(join(release,'SCHEMA.json'))),{version:1,scheduled:SCHEDULED_READ_TABLES,batch:CURSOR_READ_TABLES,enums:CURSOR_READ_ENUMS});
 assert.equal(Object.keys(SCHEDULED_READ_TABLES).length,30);assert.equal(Object.keys(CURSOR_READ_TABLES).length,9);
});

test('saved D1 bootstraps carry the complete participant-name policy before the preflight',()=>{
 for(const kind of ['SWEEP','BATCH-LIVE']){
  const prompt=d1RuntimeBootstrap(pin,kind),preflight=prompt.indexOf("<<'TSUKIMI_RUNTIME'");
  assert.ok(preflight>0&&prompt.slice(0,preflight).includes(participantNames),kind);
 }
});
