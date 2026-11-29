import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync,symlinkSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {artifacts,reliabilityPrompt} from './automation-cursor-evidence.mjs';
import {prepare,execute} from '../docs/automations/grok-second-pass/evidence/find-collaborators.mjs';
import {assess,limits as coverageLimits} from '../docs/automations/grok-second-pass/evidence/coverage.mjs';
const artifactDir=mkdtempSync(join(tmpdir(),'cursor-coverage-test-'));
after(()=>rmSync(artifactDir,{recursive:true,force:true}));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=','base64');
const imagePath=join(artifactDir,'thumbnail.png');writeFileSync(imagePath,png);
const artifact={path:imagePath,sha256:createHash('sha256').update(png).digest('hex')};
const id='00000000-0000-4000-8000-000000000001';
const request={mode:'scheduled',stream_id:id,run_id:id};
const url='postgres://grok_second_pass:local-test@localhost/test';
test('runtime discovery and SQL artifacts match the worker source',()=>{
 for(const [name,value] of Object.entries(artifacts())) assert.equal(readFileSync(new URL('../docs/automations/grok-second-pass/evidence/'+name,import.meta.url),'utf8'),value);
});
test('all runtime helper bytes, prompt pins and shared rules belong to the same release',()=>{
 const base=new URL('../docs/automations/grok-second-pass/',import.meta.url);
 const manifest=readFileSync(new URL('evidence/manifest.json',base),'utf8');
 const hash=(s)=>createHash('sha256').update(s).digest('hex');
 const hashes=JSON.parse(manifest);
 for(const [name,pin] of Object.entries(hashes))assert.equal(hash(readFileSync(new URL('evidence/'+name,base))),pin,name);
 for(const name of ['SWEEP.md','LIVE.md','BATCH-LIVE.md']) {
  const prompt=readFileSync(new URL(name,base),'utf8');
  assert.ok(prompt.includes('pinned manifest SHA-256: '+hash(manifest)),name+' has a stale runtime pin');
  assert.equal(reliabilityPrompt(prompt),prompt,name+' has stale reliability rules');
 }
 const grok=readFileSync(new URL('GROK-BOT.md',base),'utf8');
 assert.ok(grok.includes('automation-daily-sync.mjs (SHA-256 '+hashes['daily-sync.mjs']+')'));
 assert.equal(reliabilityPrompt(grok),grok);
});
test('credentials never enter argv; quoted SQL parameters and dedicated role only',()=>{
 const p=prepare(request,url);assert(!p.args.join(' ').includes('local-test'));assert.equal(p.env.PGPASSWORD,'local-test');
 assert.throws(()=>prepare(request,url.replace('grok_second_pass','postgres')));
 assert.throws(()=>prepare({...request,suspects:[id,id,id]},url));
 assert.throws(()=>prepare({...request,stream_id:"';DROP TABLE stream;--"},url));
 assert.throws(()=>prepare({...request,mode:'batch',batch_id:id,owner_id:id,run_id:'00000000-0000-4000-8000-000000000002'},url.replace('grok_second_pass','cursor_batch_reviewer')));
});
test('budget denial never reads metadata or proves solo',async()=>{
 let calls=0;const r=await execute(request,url,{claim:()=>{},query:async()=>{calls++;return 'lookup_budget_denied';}});
 assert.equal(calls,1);assert.equal(r.complete,false);assert.equal(r.status,'lookup_budget_denied');
});
test('psql environment omits service selection for both reviewer modes',()=>{
 for(const service of [undefined,'','unrelated-profile']) for(const mode of ['scheduled','batch']) {
  const inherited={...process.env};
  if(service===undefined)delete inherited.PGSERVICE;else inherited.PGSERVICE=service;
  const role=mode==='batch'?'cursor_batch_reviewer':'grok_second_pass';
  const input={...request,mode,...(mode==='batch'?{batch_id:id,owner_id:id}:{})};
  const moduleUrl=new URL('../docs/automations/grok-second-pass/evidence/find-collaborators.mjs',import.meta.url).href;
  const probe=`import {prepare} from ${JSON.stringify(moduleUrl)};
   const {env}=prepare(${JSON.stringify(input)},${JSON.stringify(url.replace('grok_second_pass',role))});
   console.log(JSON.stringify({servicePresent:Object.hasOwn(env,'PGSERVICE'),
    inheritedService:process.env.PGSERVICE??null,host:env.PGHOST,user:env.PGUSER,
    ssl:env.PGSSLMODE,timeout:env.PGCONNECT_TIMEOUT,options:env.PGOPTIONS}));`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',probe],{env:inherited,encoding:'utf8',timeout:5000});
  assert.equal(result.status,0);
  assert.deepEqual(JSON.parse(result.stdout),{servicePresent:false,inheritedService:service??null,
   host:'localhost',user:role,ssl:'require',timeout:'5',options:''});
 }
});
test('cache reader retains temporal and participation limitations',async()=>{
 const time='2026-09-21T10:00:00Z';let calls=0;
 const bundle={host:{id,videoId:'Ie3hjUX_0w4',title:'BOMBANANA',aliases:['猫汰つな'],start:time,startKind:'actual',end:null,status:'live',observedAt:time},
 candidates:[{identity:{id,name:'Towa',youtube:'UC-test'},platform:'youtube',video:{id:'abcdefghijk',channelId:'UC-test',title:'BOMBANANA 猫汰つな Cpt',description:'',start:time,startKind:'actual',end:null,status:'live',observedAt:'2026-09-21T10:10:00Z',public:true}}],suspects:[],truncated:false,observedAt:time};
 const r=await execute(request,url,{claim:()=>{},query:async()=>++calls===1?'admitted':JSON.stringify(bundle)});
 assert.equal(calls,2);assert.equal(r.provider,'not_requested');assert.equal(r.complete,false);
 assert.equal(r.candidates[0].matched_text,'猫汰つな');assert.equal(r.candidates[0].assessment,'mention_requires_participation_verification');
 assert(Buffer.byteLength(JSON.stringify(r))<8192);
});
const receipt=()=>({stream_id:id,...Object.fromEntries(['thumbnail','metadata','siblings','frame','reverse','identity'].map(f=>[f,{status:'checked',evidence:'actual inspected evidence',...(f==='thumbnail'?{artifact:{...artifact}}:{})}])),unresolved:[],participation_resolved:true,corrections_pending:false});
test('sample false completion, uncertainty and blocked frames fail honestly',()=>{
 const r=receipt();r.participation_resolved=false;r.frame={status:'blocked',evidence:'Sign in to confirm you are not a bot'};r.unresolved=['unexplained red and purple avatars'];
 assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,false);
 r.unresolved=[];assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,false);
 r.participation_resolved=true;assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,true);
 r.reverse={status:'checked',evidence:''};assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,false);
});
test('actual completed coverage passes, pending corrections never do',()=>{
 const r=receipt();assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,true);
 r.corrections_pending=true;assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,false);
 assert.throws(()=>assess({mode:'batch',stream_ids:[id],receipts:[r,r]}));
});
import {validate,limits} from '../docs/automations/grok-second-pass/evidence/capture-frame.mjs';
test('capture accepts only a video ID and bounded seek, with finite resource limits',()=>{
 assert.equal(validate({run_id:id,video_id:'Ie3hjUX_0w4',seek_seconds:226}).video_id,'Ie3hjUX_0w4');
 for(const video_id of ['https://localhost/','../passwd','x'.repeat(12)])assert.throws(()=>validate({run_id:id,video_id}));
 assert.throws(()=>validate({run_id:id,video_id:'Ie3hjUX_0w4',seek_seconds:Infinity}));
 assert.equal(limits.seconds,20);assert.equal(limits.transferStopBytes,8388608);
});

test('coverage requires every authoritative stream, including honest skipped rows',()=>{
 const other='00000000-0000-4000-8000-000000000002';
 assert.throws(()=>assess({mode:'batch',stream_ids:[id,other],receipts:[receipt()]}));
 assert.throws(()=>assess({mode:'batch',stream_ids:[other],receipts:[receipt()]}));
 const result=assess({mode:'batch',stream_ids:[id,other],receipts:[receipt(),{stream_id:other,skipped:'ended',evidence:'scoped snapshot status=ended'}]});
 assert.equal(result.reviewed,1);assert.equal(result.finish_requested_succeeded,true);
});

import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
test('missing Chrome fails closed promptly with no URL/secret leakage and one attempt',()=>{
 const input=JSON.stringify({run_id:randomUUID(),video_id:'Ie3hjUX_0w4'});
 const path=new URL('../docs/automations/grok-second-pass/evidence/capture-frame.mjs',import.meta.url);
 const options={input,encoding:'utf8',timeout:5000,env:{...process.env,PATH:'/nonexistent'}};
 const first=spawnSync(process.execPath,[path.pathname],options);
 assert.equal(first.status,0);assert.equal(JSON.parse(first.stdout).status,'capture_unavailable');
 const again=spawnSync(process.execPath,[path.pathname],options);
 assert.equal(again.status,1);assert.equal(JSON.parse(again.stdout).complete,false);
});

test('participation must be explicitly resolved even when every route was checked',()=>{
 for(const value of [false,undefined,null,'true',1]) {
  const r=receipt();r.participation_resolved=value;
  assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,false);
 }
});
test('scheduled chunks cover 65+ rows, reject missing/duplicate chunks, and define no work',()=>{
 const ids=Array.from({length:65},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
 const rows=ids.map(stream_id=>({...receipt(),stream_id}));
 const chunks=[{stream_ids:ids.slice(0,64),receipts:rows.slice(0,64)},{stream_ids:ids.slice(64),receipts:rows.slice(64)}];
 const input={mode:'scheduled',stream_ids:ids,chunks};
 assert.equal(assess(input).reviewed,65);assert.equal(assess(input).finish_requested_succeeded,true);
 assert.throws(()=>assess({...input,chunks:chunks.slice(0,1)}));
 assert.throws(()=>assess({...input,chunks:[...chunks,chunks[0]]}));
 assert.throws(()=>assess({mode:'batch',stream_ids:ids,receipts:rows}));
 chunks[1].receipts[0].participation_resolved=false;assert.equal(assess(input).finish_requested_succeeded,false);
 assert.deepEqual(assess({mode:'scheduled',stream_ids:[],chunks:[]}),{status:'no_applicable_streams',finish_requested_succeeded:true,reviewed:0,streams:[]});
 assert.throws(()=>assess({mode:'batch',stream_ids:[],receipts:[]}));
});
test('out-of-scope admission is distinct from budget denial without a second query',async()=>{
 for(const status of ['out_of_scope','lookup_budget_denied']) {
  let calls=0;const r=await execute(request,url,{claim:()=>{},query:async()=>{calls++;return status;}});
  assert.equal(r.status,status);assert.equal(r.complete,false);assert.equal(calls,1);
 }
});

test('observed HTTP404 receipt cannot masquerade as a checked thumbnail in either mode',()=>{
 for(const mode of ['batch','scheduled']) {
  const r=receipt();r.thumbnail={status:'checked',evidence:'aQqJjcuIaPY returns HTTP 404 (hqdefault_live/hq/mq/default)'};
  const chunk={stream_ids:[id],receipts:[r]};
  const input=mode==='batch'?{mode,...chunk}:{mode,stream_ids:[id],chunks:[chunk]};
  const result=assess(input);
  assert.equal(result.finish_requested_succeeded,false);
  assert.deepEqual(result.streams[0].missing,['missing_thumbnail_artifact']);
 }
});
test('coverage CLI independently checks the retained image and its exact hash',()=>{
 const path=new URL('../docs/automations/grok-second-pass/evidence/coverage.mjs',import.meta.url).pathname;
 const run=r=>spawnSync(process.execPath,[path],{input:JSON.stringify({mode:'batch',stream_ids:[id],receipts:[r]}),encoding:'utf8',timeout:5000});
 const good=run(receipt());assert.equal(good.status,0);assert.equal(JSON.parse(good.stdout).finish_requested_succeeded,true);
 const r=receipt();r.thumbnail.artifact.sha256='0'.repeat(64);
 const mismatch=run(r);assert.equal(mismatch.status,3);assert.deepEqual(JSON.parse(mismatch.stdout).streams[0].missing,['thumbnail_hash_mismatch']);
 delete r.thumbnail.artifact;
 const missing=run(r);assert.equal(missing.status,3);assert.equal(JSON.parse(missing.stdout).finish_requested_succeeded,false);
});
test('missing, non-image, oversized and nonregular thumbnail artifacts fail closed',()=>{
 const htmlPath=join(artifactDir,'error.jpg');const html=Buffer.from('<html>HTTP 404 Not Found, not a thumbnail</html>');writeFileSync(htmlPath,html);
 const bigPath=join(artifactDir,'big.jpg');writeFileSync(bigPath,Buffer.alloc(coverageLimits.thumbnailBytes+1));
 const dirPath=join(artifactDir,'directory');mkdirSync(dirPath);
 const linkPath=join(artifactDir,'link.png');symlinkSync(imagePath,linkPath);
 const cases=[
  [{path:join(artifactDir,'missing.png'),sha256:artifact.sha256},'unreadable_thumbnail_artifact'],
  [{path:'relative.png',sha256:artifact.sha256},'missing_thumbnail_artifact'],
  [{path:imagePath,sha256:'not-a-hash'},'missing_thumbnail_artifact'],
  [{path:htmlPath,sha256:createHash('sha256').update(html).digest('hex')},'invalid_thumbnail_image_signature'],
  [{path:bigPath,sha256:artifact.sha256},'invalid_thumbnail_artifact'],
  [{path:dirPath,sha256:artifact.sha256},'invalid_thumbnail_artifact'],
  [{path:linkPath,sha256:artifact.sha256},'unreadable_thumbnail_artifact'],
 ];
 for(const [value,error] of cases) {
  const r=receipt();r.thumbnail.artifact=value;
  const result=assess({mode:'batch',stream_ids:[id],receipts:[r]});
  assert.equal(result.finish_requested_succeeded,false);assert.deepEqual(result.streams[0].missing,[error]);
 }
});
test('a FIFO thumbnail cannot hang the coverage process',()=>{
 const fifo=join(artifactDir,'thumbnail.fifo');
 const created=spawnSync('mkfifo',[fifo],{timeout:5000});assert.equal(created.status,0);
 const r=receipt();r.thumbnail.artifact.path=fifo;
 const path=new URL('../docs/automations/grok-second-pass/evidence/coverage.mjs',import.meta.url).pathname;
 const result=spawnSync(process.execPath,[path],{input:JSON.stringify({mode:'batch',stream_ids:[id],receipts:[r]}),encoding:'utf8',timeout:5000});
 assert.equal(result.status,3);assert.deepEqual(JSON.parse(result.stdout).streams[0].missing,['invalid_thumbnail_artifact']);
});
test('local artifact byte budget is shared by all scheduled chunks',()=>{
 // A signature-compatible fixture is sufficient here: this checks byte/hash
 // admission, not decoding or the model's semantic image interpretation.
 const bytes=Buffer.alloc(coverageLimits.thumbnailBytes);png.copy(bytes);
 const path=join(artifactDir,'large.png');writeFileSync(path,bytes);
 const large={path,sha256:createHash('sha256').update(bytes).digest('hex')};
 const ids=Array.from({length:33},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
 const rows=ids.map(stream_id=>{const r=receipt();r.stream_id=stream_id;r.thumbnail.artifact=large;return r;});
 const result=assess({mode:'scheduled',stream_ids:ids,chunks:[{stream_ids:ids.slice(0,20),receipts:rows.slice(0,20)},{stream_ids:ids.slice(20),receipts:rows.slice(20)}]});
 assert.equal(result.finish_requested_succeeded,false);
 assert.equal(result.streams[0].complete,true);
 assert.equal(result.streams.at(-1).complete,false);assert.equal(result.streams.at(-1).deferred,true);
 assert.deepEqual(result.streams.at(-1).missing,['thumbnail_artifact_budget_deferred']);
});

test('existing JPEG and WebP thumbnails pass without decoding or new fetches',()=>{
 const fixtures={"JPEG":"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDw6iiivuTmP//Z","WEBP":"UklGRjgAAABXRUJQVlA4ICwAAABwAQCdASoCAAIAAUAmJaACdAFAAAD+/HaP/7B3//nAf/84D+mDyzOFefAAAA=="};
 for(const [format,encoded] of Object.entries(fixtures)) {
  const bytes=Buffer.from(encoded,'base64');const path=join(artifactDir,'valid.'+format.toLowerCase());writeFileSync(path,bytes);
  const r=receipt();r.thumbnail.artifact={path,sha256:createHash('sha256').update(bytes).digest('hex')};
  assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,true);
  r.thumbnail.status='blocked';assert.equal(assess({mode:'batch',stream_ids:[id],receipts:[r]}).finish_requested_succeeded,false);
 }
});

test('high-bit substitutions never satisfy exact PNG or WebP marker signatures',()=>{
 const webp=Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAABwAQCdASoCAAIAAUAmJaACdAFAAAD+/HaP/7B3//nAf/84D+mDyzOFefAAAA==','base64');
 const path=new URL('../docs/automations/grok-second-pass/evidence/coverage.mjs',import.meta.url).pathname;
 for(const [base,offset,marker] of [[png,12,'IHDR'],[webp,0,'RIFF'],[webp,8,'WEBP'],[webp,12,'VP8 '],[webp,12,'VP8L'],[webp,12,'VP8X']]) {
  const bytes=Buffer.from(base);bytes.write(marker,offset,'ascii');
  // These are signature fixtures, not a claim to decode VP8L/VP8X bodies.
  for(let i=0;i<marker.length;i++)bytes[offset+i]|=0x80;
  const image=join(artifactDir,'high-bit-'+marker.trim()+'.img');writeFileSync(image,bytes);
  const r=receipt();r.thumbnail.artifact={path:image,sha256:createHash('sha256').update(bytes).digest('hex')};
  const result=spawnSync(process.execPath,[path],{input:JSON.stringify({mode:'batch',stream_ids:[id],receipts:[r]}),encoding:'utf8',timeout:5000});
  assert.equal(result.status,3,marker);
  const output=JSON.parse(result.stdout);assert.equal(output.finish_requested_succeeded,false,marker);
  assert.deepEqual(output.streams[0].missing,['invalid_thumbnail_image_signature'],marker);
 }
});
