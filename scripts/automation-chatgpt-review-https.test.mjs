import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync,chmodSync,symlinkSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {Writable} from 'node:stream';
import {runtimeManifest} from './automation-review-runtime.mjs';
import {runHttpsReview,runHttpsReviewCli,HttpsReviewDriverError,RUNTIME_FILES,RUNTIME_PIN} from './automation-chatgpt-review-https.mjs';

const root=mkdtempSync(join(tmpdir(),'review-https-driver-'));after(()=>rmSync(root,{recursive:true,force:true}));
const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',batch='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',stream='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const instant=Date.parse('2026-10-05T00:00:00Z');let sequence=0;
const bundleProtocol='tsukimi-review-runtime/postgres-https-v1',protocols={batch:'tsukimi-cursor-review/v1',scheduled:'tsukimi-scheduled-review/v1'};
const names=['README.md','FAILURE-MODES.md','TRANSPORT-PARITY.md','OPERATIONS.md','SCHEMA.json','SWEEP.md','BATCH-LIVE.md','client/automation-review-postgres-client.mjs','client/automation-review-output.mjs','evidence/capture-frame.mjs','evidence/coverage.mjs','evidence/daily-sync.mjs'];
const marker='<!-- cursor-evidence:v1 -->\nAll required thumbnail and participant facets; full far-future coverage.\n<!-- /cursor-evidence:v1 -->\n<!-- review-reliability:v1 -->\nFull reliability facet.\n<!-- /review-reliability:v1 -->\n';
function fixture({mode='batch',prompt=marker}={}){
  const directory=join(root,'source-'+(++sequence));mkdirSync(directory);
  for(const name of names){mkdirSync(dirname(join(directory,name)),{recursive:true});writeFileSync(join(directory,name),name.endsWith('.md')?'# Trusted fixture\n\n---\n\n'+prompt:'{}\n');}
  const manifest=runtimeManifest(directory,{protocol:bundleProtocol,files:names});writeFileSync(join(directory,'runtime-manifest.json'),manifest);
  const pin=createHash('sha256').update(manifest).digest('hex'),calls=[],probes=[];
  const environment={PATH:'/fixture/bin',[(mode==='batch'?'CURSOR':'SCHEDULED')+'_REVIEW_URL']:'https://gateway.fixture.invalid/internal/'+(mode==='batch'?'cursor':'scheduled')+'-review',[(mode==='batch'?'CURSOR':'SCHEDULED')+'_REVIEW_TOKEN']:'disposable-private-token'.repeat(3),HTTPS_PROXY:'http://private-proxy.fixture.invalid:8080'};
  const options={mode,sourceDirectory:directory,expectedPin:pin,destinationRoot:join(root,'install-'+sequence),environment,nodeVersion:'22.23.2',now:()=>instant,randomUUID:()=>owner,
    spawn:(name,args,settings)=>{probes.push({name,args,settings});return {status:0,stdout:name==='python3'?'Python 3.12.3\n':'Google Chrome 154.0.1.1\n'};},
    request:async(bytes)=>{calls.push(JSON.parse(bytes));throw Error('unexpected request private-token');}};
  return {directory,pin,calls,probes,options};
}

test('preflight verifies fixed12file bundle and only2 bounded version probes with local presence booleans',async()=>{
  const f=fixture();assert.deepEqual(RUNTIME_FILES,names);
  const result=await runHttpsReview({...f.options,action:'preflight'});
  assert.equal(result.status,'local_ready');assert.equal(result.runtime_manifest_sha256,f.pin);assert.equal(result.runtime_files,12);
  assert.equal(result.gateway_verified,false);assert.equal(result.endpoint_configured,true);assert.equal(result.credential_configured,true);assert.equal(result.proxy_configured,true);
  assert.ok(!Object.hasOwn(result,'instructions'));assert.equal(f.calls.length,0);
  assert.deepEqual(f.probes.map(value=>value.name),['python3','google-chrome-stable']);
  assert.ok(f.probes.every(value=>value.settings.timeout===2000&&value.settings.maxBuffer===1024));
  assert.ok(f.probes.every(value=>!Object.keys(value.settings.env).some(key=>key.includes('TOKEN')||key.includes('URL')||key.includes('PROXY'))));
  assert.ok(!JSON.stringify(result).includes('private-token'));assert.ok(!JSON.stringify(result).includes('gateway.fixture'));
});

test('changed manifest/files/symlink/missing separator or unbounded instructions stop before tools or HTTP',async()=>{
  for(const change of ['manifest','file','symlink','separator','instructions']){
    const f=fixture({prompt:change==='instructions'?marker+'x'.repeat(65537):marker});
    if(change==='manifest')writeFileSync(join(f.directory,'runtime-manifest.json'),'{}');
    if(change==='file')writeFileSync(join(f.directory,'evidence/coverage.mjs'),'changed');
    if(change==='symlink'){rmSync(join(f.directory,'evidence/coverage.mjs'));symlinkSync(join(f.directory,'SCHEMA.json'),join(f.directory,'evidence/coverage.mjs'));}
    if(change==='separator'){
      writeFileSync(join(f.directory,'BATCH-LIVE.md'),'# no instructions separator');
      const manifest=runtimeManifest(f.directory,{protocol:bundleProtocol,files:names});writeFileSync(join(f.directory,'runtime-manifest.json'),manifest);f.options.expectedPin=createHash('sha256').update(manifest).digest('hex');
    }
    await assert.rejects(runHttpsReview({...f.options,action:'preflight'}),error=>error instanceof HttpsReviewDriverError&&error.outcome==='not_attempted'&&(change!=='instructions'||error.code==='instructions_limit'));
    assert.equal(f.probes.length,0);assert.equal(f.calls.length,0);
  }
});

const operations=['capabilities','scope','read','lookup_identities','find_collaborators','classification','mutate','create_event','upsert_twitch'];
const caps=(mode='batch',extra={})=>({role:mode==='batch'?'cursor_batch_reviewer':'grok_second_pass',storage:'postgres',mode:'write',ready:true,evidence_reads:true,operations:mode==='batch'?[...operations,'claim_ready','finish']:operations,max_scope_streams:mode==='batch'?64:4096,max_mutations:48,max_event_members:64,max_twitch_evidence_bytes:8192,...extra});
const claim={status:'claimed',batch_id:batch,stream_ids:[stream],lease_until:'2026-10-05T00:30:00.123456Z'};
const scope={stream_ids:[stream],observed_at:'2026-10-05T00:00:00.123456Z',run_expires_at:'2026-10-05T01:00:00.123456Z'};
function remote(f,{capabilities=caps(f.options.mode),result=f.options.mode==='batch'?claim:scope,failure}={}){
  f.options.request=async(bytes,settings)=>{
    const value=JSON.parse(bytes);f.calls.push({value,settings});
    if(value.operation!=='capabilities'&&failure)throw failure;
    return JSON.stringify({protocol:protocols[f.options.mode],result:value.operation==='capabilities'?capabilities:result});
  };
}

test('diagnostic uses one accounting capabilities call, no owner/scope/research and no instruction output',async()=>{
  const f=fixture();remote(f);f.options.randomUUID=()=>{throw Error('no UUID allowed');};
  const result=await runHttpsReview({...f.options,action:'diagnostic'});
  assert.equal(result.status,'capabilities_verified');assert.equal(result.gateway_verified,true);assert.equal(result.read_only,true);
  assert.equal(result.effective_mode,'report-only');assert.ok(!own(result,'instructions'));assert.ok(!own(result,'owner_id'));
  assert.equal(f.calls.length,1);assert.deepEqual(f.calls[0].value,{protocol:protocols.batch,operation:'capabilities'});
});
const own=(value,key)=>Object.hasOwn(value,key);

test('wrong D1/role/limits/readiness/operations/extra capability keys cannot create an owner or claim',async()=>{
  const invalid=[{storage:'d1'},{role:'postgres'},{ready:false},{evidence_reads:false},{mode:'unknown'},{max_scope_streams:4096},{max_mutations:49},{max_event_members:65},{max_twitch_evidence_bytes:8193},
    {operations:operations},{operations:[...caps().operations,'execute_sql']},{operations:[...caps().operations,'finish']},{unexpected:true}];
  for(const extra of invalid){const f=fixture();remote(f,{capabilities:caps('batch',extra)});f.options.randomUUID=()=>{throw Error('no UUID on bad capability');};
    await assert.rejects(runHttpsReview(f.options),error=>error instanceof HttpsReviewDriverError&&!own(error.toJSON(),'owner_id'));
    assert.equal(f.calls.length,1);assert.equal(f.calls[0].value.operation,'capabilities');
  }
});

test('malformed capability wire or native errors stop before UUID generation with sanitized outcomes',async()=>{
  for(const response of ['{',JSON.stringify({protocol:protocols.scheduled,result:caps()}),JSON.stringify({protocol:protocols.batch,result:caps(),extra:'private-token'}),Buffer.from('{}')]){
    const f=fixture();f.options.randomUUID=()=>{throw Error('must not generate');};
    f.options.request=async input=>{f.calls.push(JSON.parse(input));return response;};
    await assert.rejects(runHttpsReview(f.options),error=>error.code==='gateway_capabilities_invalid'&&!own(error.toJSON(),'owner_id')&&!JSON.stringify(error.toJSON()).includes('private'));
    assert.equal(f.calls.length,1);
  }
  for(const outcome of ['not_attempted','rejected','unknown','private-token']){
    const f=fixture();f.options.request=async input=>{f.calls.push(JSON.parse(input));throw Object.assign(Error('native URL/token private-token'),{outcome});};
    await assert.rejects(runHttpsReview(f.options),error=>error.outcome===(outcome==='private-token'?'unknown':outcome)&&!JSON.stringify(error.toJSON()).includes('private'));assert.equal(f.calls.length,1);
  }
});

test('one fresh owner claim yields complete validated instructions and authoritative fixed scope without other operations',async()=>{
  const f=fixture();remote(f);let generated=0;f.options.randomUUID=()=>{generated++;return owner;};
  const result=await runHttpsReview(f.options);
  assert.equal(result.status,'claimed');assert.equal(result.owner_id,owner);assert.equal(result.batch_id,batch);assert.deepEqual(result.stream_ids,[stream]);assert.equal(result.lease_until,claim.lease_until);
  assert.equal(generated,1);assert.equal(f.calls.length,2);assert.deepEqual(f.calls[1].value,{protocol:protocols.batch,operation:'claim_ready',owner_id:owner});
  assert.ok(f.calls.every(call=>call.settings.mode==='batch'&&call.settings.deadlineMs===20000));
  assert.equal(result.gateway_verified,true);assert.equal(result.research_started,false);
  assert.ok(result.instructions.endsWith(marker));assert.ok(result.instructions.includes('Owner policy (2026-09-25)'));assert.ok(result.instructions.includes('Owner policy (2026-10-02)'));
  assert.ok(result.instructions.includes('Never repeat bootstrap'));assert.ok(!JSON.stringify(result).includes('private-token'));
});

test('unavailable is quiet and effective report-only wins over either side',async()=>{
  const f=fixture();remote(f,{result:{status:'unavailable'}});const empty=await runHttpsReview(f.options);
  assert.equal(empty.status,'unavailable');assert.equal(empty.research_started,false);assert.ok(!own(empty,'instructions'));assert.ok(!own(empty,'owner_id'));assert.equal(f.calls.length,2);
  for(const [localMode,serverMode]of [['report-only','write'],['write','report-only'],['report-only','report-only']]){
    const g=fixture();g.options.environment.REVIEW_MODE=localMode;remote(g,{capabilities:caps('batch',{mode:serverMode})});
    const result=await runHttpsReview(g.options);assert.equal(result.effective_mode,'report-only');assert.equal(result.status,'claimed');assert.equal(g.calls.length,2);
  }
});

test('malformed or uncertain claims preserve sole owner as unknown without instructions, replay or finish',async()=>{
  const invalid=[{...claim,batch_id:[batch]},{...claim,stream_ids:[]},{...claim,stream_ids:[stream,stream]},{...claim,stream_ids:Array(65).fill(stream)},{...claim,lease_until:'2026-10-04T23:59:59Z'},
    {...claim,lease_until:'2026-10-05T00:31:00.001Z'},{...claim,owner_id:owner},{status:'unavailable',reason:'anything'}];
  for(const result of invalid){const f=fixture();remote(f,{result});
    await assert.rejects(runHttpsReview(f.options),error=>{assert.equal(error.outcome,'unknown');assert.equal(error.owner_id,owner);assert.equal(error.toJSON().retry,false);assert.ok(!own(error.toJSON(),'instructions'));return true;});
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].value.operation,'claim_ready');
  }
  const f=fixture();remote(f,{failure:Error('URL https://private/token secret-native-error')});
  await assert.rejects(runHttpsReview(f.options),error=>error.outcome==='unknown'&&error.owner_id===owner&&!JSON.stringify(error.toJSON()).includes('private'));assert.equal(f.calls.length,2);
  for(const response of ['{',JSON.stringify({protocol:protocols.scheduled,result:claim}),'x'.repeat(65537)]){
    const g=fixture();g.options.request=async input=>{const value=JSON.parse(input);g.calls.push(value);return value.operation==='capabilities'?JSON.stringify({protocol:protocols.batch,result:caps()}):response;};
    await assert.rejects(runHttpsReview(g.options),error=>error.outcome==='unknown'&&error.owner_id===owner);assert.equal(g.calls.length,2);
  }
});

test('scheduled scope keeps complete4096IDs and fixed registered deadline, including empty scope',async()=>{
  for(const count of [0,4096]){
    const f=fixture({mode:'scheduled'}),ids=Array.from({length:count},(_,i)=>'cccccccc-cccc-4ccc-8ccc-'+String(i).padStart(12,'0'));
    remote(f,{result:{...scope,stream_ids:ids}});const result=await runHttpsReview(f.options);
    assert.equal(result.status,'ready');assert.equal(result.run_id,owner);assert.deepEqual(result.stream_ids,ids);assert.equal(result.run_expires_at,scope.run_expires_at);assert.equal(result.observed_at,scope.observed_at);
    assert.equal(f.calls.length,2);assert.deepEqual(f.calls[1].value,{protocol:protocols.scheduled,operation:'scope',run_id:owner});
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=262144);assert.ok(result.instructions.endsWith(marker));
  }
});

test('scope overflow/malformed/unknown registration keeps original run_id and never creates another',async()=>{
  for(const result of [{...scope,stream_ids:Array(4097).fill(stream)},{...scope,stream_ids:[stream,stream]},{...scope,run_expires_at:null},{...scope,run_expires_at:'2026-10-05T02:00:00Z'},{...scope,more:true}]){
    const f=fixture({mode:'scheduled'});remote(f,{result});await assert.rejects(runHttpsReview(f.options),error=>error.outcome==='unknown'&&error.run_id===owner&&error.toJSON().retry===false);assert.equal(f.calls.length,2);
  }
  const f=fixture({mode:'scheduled'});remote(f,{failure:Error('private/token')});await assert.rejects(runHttpsReview(f.options),error=>error.outcome==='unknown'&&error.run_id===owner&&!JSON.stringify(error.toJSON()).includes('private'));assert.equal(f.calls.length,2);
});

test('CLI awaits complete output and maps synchronous/async lost receipts to retained batch/scheduled authority',async()=>{
  for(const mode of ['batch','scheduled'])for(const fault of ['sync','async']){
    const f=fixture({mode});remote(f);let stderr='';
    const output=new Writable({write(_bytes,_encoding,callback){queueMicrotask(()=>callback(Error('private-token failed output')));}});
    if(fault==='sync')output.write=()=>{throw Error('private URL failed output');};
    const errors=new Writable({write(bytes,_encoding,callback){stderr+=bytes;callback();}});
    const result=await runHttpsReviewCli({args:['--mode',mode],environment:f.options.environment,stdout:output,stderr:errors,prepare:options=>runHttpsReview({...f.options,...options,destinationRoot:f.options.destinationRoot})});
    assert.equal(result,3);const receipt=JSON.parse(stderr);assert.equal(receipt.outcome,'unknown');assert.equal(receipt.retry,false);
    assert.equal(receipt[mode==='batch'?'owner_id':'run_id'],owner);assert.ok(!stderr.includes('private'));assert.equal(f.calls.length,2);
  }
});

test('unavailable output loss still retains attempted owner privately, and CLI trust overrides are forbidden',async()=>{
  const f=fixture();remote(f,{result:{status:'unavailable'}});let stderr='';
  const stdout=new Writable({write(_bytes,_encoding,callback){callback(Error('broken'));}}),errors=new Writable({write(bytes,_encoding,callback){stderr+=bytes;callback();}});
  assert.equal(await runHttpsReviewCli({args:['--mode','batch'],environment:f.options.environment,stdout,stderr:errors,prepare:()=>runHttpsReview(f.options)}),3);
  assert.equal(JSON.parse(stderr).owner_id,owner);assert.equal(f.calls.length,2);
  for(const args of [['--mode','batch','--pin',f.pin],['--mode','batch','--source',f.directory],['--mode','batch','--preflight','--diagnostic']]){
    let prepared=0,diagnostic='';const errorOutput=new Writable({write(bytes,_encoding,callback){diagnostic+=bytes;callback();}});
    assert.equal(await runHttpsReviewCli({args,stderr:errorOutput,prepare:()=>{prepared++;}}),1);assert.equal(prepared,0);assert.equal(JSON.parse(diagnostic).outcome,'not_attempted');
  }
});

test('only verified installed client is imported, and later installed tampering blocks before startup',async()=>{
  const f=fixture(),key='__driverImports'+sequence;
  const code='globalThis['+JSON.stringify(key)+']=[import.meta.url];export async function requestPostgresReview(bytes){const op=JSON.parse(bytes).operation;return JSON.stringify({protocol:"tsukimi-cursor-review/v1",result:op==="capabilities"?'+JSON.stringify(caps())+':'+JSON.stringify(claim)+'});}\n';
  writeFileSync(join(f.directory,'client/automation-review-postgres-client.mjs'),code);
  const manifest=runtimeManifest(f.directory,{protocol:bundleProtocol,files:names});writeFileSync(join(f.directory,'runtime-manifest.json'),manifest);
  f.options.expectedPin=createHash('sha256').update(manifest).digest('hex');delete f.options.request;
  const result=await runHttpsReview(f.options);assert.equal(result.status,'claimed');
  assert.deepEqual(globalThis[key],[pathToFileURL(join(result.REVIEW_RUNTIME_DIR,'client/automation-review-postgres-client.mjs')).href]);delete globalThis[key];
  const installed=join(result.REVIEW_RUNTIME_DIR,'client/automation-review-postgres-client.mjs');chmodSync(installed,0o644);writeFileSync(installed,'throw Error("untrusted client");');
  f.options.request=()=>{throw Error('should not be reached');};
  await assert.rejects(runHttpsReview(f.options),error=>error.code==='runtime_invalid');
});

test('published immutable source fits full prompt coverage and the maximum scheduled scope before registration',async()=>{
  const f=fixture({mode:'scheduled'});remote(f,{result:{...scope,stream_ids:Array.from({length:4096},(_,i)=>'cccccccc-cccc-4ccc-8ccc-'+String(i).padStart(12,'0'))}});
  const source=fileURLToPath(new URL('../docs/automations/grok-second-pass/releases/'+RUNTIME_PIN+'/',import.meta.url));
  const result=await runHttpsReview({...f.options,sourceDirectory:source,expectedPin:RUNTIME_PIN});
  const body=readFileSync(join(source,'SWEEP.md'),'utf8').split('\n---\n').slice(1).join('\n---\n');
  assert.ok(result.instructions.endsWith(body));assert.equal(result.stream_ids.length,4096);assert.ok(Buffer.byteLength(JSON.stringify(result))<=262144);
  assert.ok(result.instructions.includes('thumbnail'));assert.ok(result.instructions.includes('review-reliability:v1'));assert.equal(f.calls.length,2);
});

for(const mode of ['batch','scheduled'])test('owner-authorized thumbnail website overlay preserves '+mode+' frozen prompt, full scope and bounded startup',async()=>{
  const f=fixture({mode}),ids=Array.from({length:mode==='batch'?64:4096},(_,i)=>'cccccccc-cccc-4ccc-8ccc-'+String(i).padStart(12,'0'));
  remote(f,{result:mode==='batch'?{...claim,stream_ids:ids}:{...scope,stream_ids:ids}});
  const pin='9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279';assert.equal(RUNTIME_PIN,pin);
  const source=fileURLToPath(new URL('../docs/automations/grok-second-pass/releases/'+pin+'/',import.meta.url));
  const promptPath=join(source,mode==='batch'?'BATCH-LIVE.md':'SWEEP.md'),promptBytes=readFileSync(promptPath),manifestBytes=readFileSync(join(source,'runtime-manifest.json'));
  const full=promptBytes.toString('utf8'),separator='\n---\n',body=full.slice(full.indexOf(separator)+separator.length);
  const result=await runHttpsReview({...f.options,sourceDirectory:source,expectedPin:pin});
  assert.equal(result.runtime_manifest_sha256,pin);assert.equal(result.runtime_files,12);assert.deepEqual(result.stream_ids,ids);
  assert.equal(result[mode==='batch'?'owner_id':'run_id'],owner);assert.equal(result[mode==='batch'?'lease_until':'run_expires_at'],mode==='batch'?claim.lease_until:scope.run_expires_at);
  assert.equal(f.calls.length,2);assert.deepEqual(f.calls.map(call=>call.value.operation),['capabilities',mode==='batch'?'claim_ready':'scope']);
  assert.ok(result.instructions.endsWith(body));assert.deepEqual(readFileSync(promptPath),promptBytes);assert.deepEqual(readFileSync(join(source,'runtime-manifest.json')),manifestBytes);
  assert.ok(Buffer.byteLength(JSON.stringify({instructions:result.instructions}))<=65536);assert.ok(Buffer.byteLength(JSON.stringify(result))<=262144);
  const heading='Owner-authorized YouTube thumbnail grabber workflow',site='https://youtube-thumbnail-grabber.com/',api='https://app.youtube-thumbnail-grabber.com/api/downloadThumbnail';
  for(const required of [heading,site,api])assert.equal(result.instructions.split(required).length-1,1,mode+' instructions must contain '+required+' exactly once');
  const overlay=result.instructions.slice(result.instructions.indexOf(heading),-body.length);
  assert.match(overlay,/native Cloud Browser/i);assert.match(overlay,/actual (?:public )?form/i);assert.match(overlay,/only one (?:exact )?public (?:video )?ID/i);
  assert.match(overlay,/(?:retain|capture|save).*?(?:actual )?image/is);assert.match(overlay,/inspect.*?pixels/is);
  assert.match(overlay,/API.*?unavailable/is);assert.match(overlay,/no (?:routine )?API (?:calls|requests)/i);assert.match(overlay,/no retr(?:y|ies)/i);
  assert.match(overlay,/(?:missing|unavailable).*?native (?:Cloud )?Browser|native (?:Cloud )?Browser.*?(?:missing|unavailable)/is);
  assert.match(overlay,/(?:no|zero) (?:shell|curl).*?fallback/is);assert.match(overlay,/(?:blocked|blocker)/i);
  assert.match(overlay,/at most 64 (?:total )?public (?:video )?ID submissions/i);assert.match(overlay,/including (?:failed submissions|failed responses|failures)/i);
  assert.match(overlay,/at most 4 (?:intended )?browser actions (?:per|\/)\s*(?:public )?(?:video )?ID/i);
  assert.match(overlay,/2\s*MiB\s*(?:\/image|per (?:retained )?image)/i);assert.match(overlay,/64\s*MiB/i);assert.match(overlay,/(?:total|aggregate).*?(?:retained|artifact)/is);
  assert.match(overlay,/automatic browser network (?:usage|bytes).*?(?:unknown|not .*?bounded)/is);
  assert.doesNotMatch(overlay,/supported fixed download endpoint|supported HTTPS GET|browser is optional/i);
  assert.match(overlay,/tighter .*?research budgets/i);assert.match(overlay,/deadline/i);
  assert.match(overlay,/entire HQ thumbnail.*?all edges.*?content.*?visible.*?unobscured.*?partial.*?clipped.*?overlaid.*?obstructed.*?(?:blocked|incomplete)/is);
  assert.match(overlay,/(?:never|do not) click (?:the )?site's download buttons/i);
  assert.match(overlay,/default ChatGPT Work cloud.*?native Cloud Browser/is);
  assert.match(overlay,/custom Codex Cloud environments.*?(?:do not|lack|without).*?(?:native )?browser/is);
  const canonical='https://img.youtube.com/vi/<same validated11-character public ID>/hqdefault.jpg';
  assert.equal(overlay.split(canonical).length-1,1,'one deterministic canonical HQ source in '+mode+' overlay');
  assert.match(overlay,/after (?:that|the) (?:form )?submission.*?navigate once.*?canonical/is);
  assert.match(overlay,/same .*?ID.*?scoped metadata/is);
  assert.match(overlay,/viewport screenshot.*?(?:entire|whole).*?HQ/is);
  assert.match(overlay,/(?:avoid|do not|never).*?fullPage.*?(?:heavy|site)/is);
  assert.match(overlay,/(?:never|do not).*?(?:repeat|retry).*?failed site HQ/is);
  assert.match(overlay,/no .*?redirect.*?arbitrary host/is);
  assert.match(overlay,/fill.*?submit.*?canonical navigation.*?capture/is);
  assert.match(overlay,/reuse.*?form.*?image.*?tab/is);
  assert.match(overlay,/480.*?360.*?(?:placeholder|invalid).*?(?:blocked|incomplete)/is);
});

async function nativeFixture({mode='batch',breakOutput=false,scopeCount=1,chrome=true}={}){
  const directory=join(root,'native-'+(++sequence));mkdirSync(directory);const bin=join(directory,'bin');mkdirSync(bin);
  const probeLog=join(directory,'probes.jsonl');
  for(const name of chrome?['python3','google-chrome-stable']:['python3']){
    const code='#!'+process.execPath+'\nconst fs=require("node:fs");fs.appendFileSync('+JSON.stringify(probeLog)+',JSON.stringify(process.argv.slice(2))+"\\n");console.log('+JSON.stringify(name==='python3'?'Python 3.12.3':'Google Chrome 154.0.1.1')+');\n';
    writeFileSync(join(bin,name),code);chmodSync(join(bin,name),0o755);
  }
  const key=join(directory,'key.pem'),certificate=join(directory,'ca.pem'),config=join(directory,'openssl.cnf');
  writeFileSync(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=gateway.fixture.invalid\n[ext]\nsubjectAltName=DNS:gateway.fixture.invalid,DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature,keyEncipherment\n');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',certificate,'-config',config,'-days','1'],{stdio:'ignore'});
  const sockets=new Set(),calls=[],connects=[];let child;
  const track=socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));};
  const endpoint=https.createServer({key:readFileSync(key),cert:readFileSync(certificate)},async(req,res)=>{
    const chunks=[];for await(const part of req)chunks.push(part);const value=JSON.parse(Buffer.concat(chunks));calls.push({value,headers:req.headers,url:req.url});
    let result;if(value.operation==='capabilities')result=caps(mode);
    else if(mode==='batch')result={...claim,lease_until:new Date(Date.now()+30*60000).toISOString()};
    else {const current=Date.now();result={stream_ids:Array.from({length:scopeCount},(_,i)=>'cccccccc-cccc-4ccc-8ccc-'+String(i).padStart(12,'0')),observed_at:new Date(current).toISOString(),run_expires_at:new Date(current+60*60000).toISOString()};}
    if(breakOutput&&value.operation!=='capabilities'){child.stdout.destroy();await new Promise(resolve=>setImmediate(resolve));}
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({protocol:protocols[mode],result}));
  });
  endpoint.on('connection',track);endpoint.on('tlsClientError',()=>{});await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
  const proxy=http.createServer();proxy.on('connection',track);proxy.on('connect',(req,socket,head)=>{
    connects.push({authority:req.url,headers:req.headers});const upstream=net.connect(endpoint.address().port,'127.0.0.1');track(upstream);
    socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());upstream.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);socket.pipe(upstream);upstream.pipe(socket);});
  });await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const route=mode==='batch'?'cursor-review':'scheduled-review',prefix=mode==='batch'?'CURSOR':'SCHEDULED';
  const environment={PATH:bin,HOME:directory,NODE_EXTRA_CA_CERTS:certificate,TSUKIMI_REVIEW_RUNTIME_ROOT:join(directory,'installed'),
    [prefix+'_REVIEW_URL']:'https://gateway.fixture.invalid:'+endpoint.address().port+'/internal/'+route,[prefix+'_REVIEW_TOKEN']:'private-native-fixture-token'.repeat(3),HTTPS_PROXY:'http://127.0.0.1:'+proxy.address().port,NO_PROXY:'*'};
  return {calls,connects,environment,probeLog,async run(args=['--mode',mode]){
    child=spawn(process.execPath,[fileURLToPath(new URL('./automation-chatgpt-review-https.mjs',import.meta.url)),...args],{env:environment,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',part=>stdout+=part);child.stdout.on('error',()=>{});child.stderr.on('data',part=>stderr+=part);
    const timer=setTimeout(()=>child.kill('SIGKILL'),15000);
    try{return await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal,stdout,stderr}));});}finally{clearTimeout(timer);}
  },async close(){if(child?.exitCode===null)child.kill('SIGKILL');for(const socket of sockets)socket.destroy();await Promise.all([new Promise(resolve=>endpoint.close(resolve)),new Promise(resolve=>proxy.close(resolve))]);}};
}

test('native CLI installs pinned runtime locally without a network preflight or exposed trust override',async()=>{
  const f=await nativeFixture();
  try {const result=await f.run(['--mode','batch','--preflight']);assert.equal(result.code,0,result.stderr);assert.equal(result.signal,null);
    const receipt=JSON.parse(result.stdout);assert.equal(receipt.runtime_manifest_sha256,RUNTIME_PIN);assert.equal(receipt.gateway_verified,false);assert.equal(f.calls.length,0);assert.equal(f.connects.length,0);
    assert.equal(readFileSync(f.probeLog,'utf8').trim().split('\n').length,2);
  } finally {await f.close();}
});

test('native CLI consumes verified installed client through TLS proxy for one claim and a complete4096-ID scheduled scope',async()=>{
  for(const mode of ['batch','scheduled']){
    const f=await nativeFixture({mode,scopeCount:4096});
    try {const result=await f.run();assert.equal(result.code,0,result.stderr);assert.equal(result.signal,null);assert.equal(result.stderr,'');
      const receipt=JSON.parse(result.stdout);assert.equal(receipt.runtime_manifest_sha256,RUNTIME_PIN);assert.equal(receipt.status,mode==='batch'?'claimed':'ready');
      assert.equal(receipt.stream_ids.length,mode==='batch'?1:4096);assert.ok(Buffer.byteLength(result.stdout)<=262144);assert.ok(receipt.instructions.includes('cursor-evidence:v1'));
      assert.equal(f.calls.length,2);assert.deepEqual(f.calls.map(call=>call.value.operation),['capabilities',mode==='batch'?'claim_ready':'scope']);
      assert.equal(f.connects.length,2);assert.ok(f.connects.every(connect=>connect.headers.authorization===undefined));
      assert.equal(f.calls[1].value[mode==='batch'?'owner_id':'run_id'],receipt[mode==='batch'?'owner_id':'run_id']);
      assert.ok(!result.stdout.includes('private-native-fixture-token'));assert.ok(!result.stderr.includes('private-native-fixture-token'));
    } finally {await f.close();}
  }
});

test('native broken stdout pipe after acknowledged claim preserves original owner unknown with no replay',async()=>{
  const f=await nativeFixture({breakOutput:true});
  try {const result=await f.run();assert.equal(result.code,3,result.stderr);assert.equal(result.signal,null);assert.equal(result.stdout,'');
    const error=JSON.parse(result.stderr);assert.equal(error.outcome,'unknown');assert.equal(error.retry,false);assert.equal(error.owner_id,f.calls[1].value.owner_id);
    assert.equal(f.calls.length,2);assert.equal(f.connects.length,2);assert.ok(!result.stderr.includes('private-native-fixture-token'));
  } finally {await f.close();}
});

test('old Node, missing Python/Chrome and invalid modes block without requests',async()=>{
  for(const change of ['node','python','chrome','mode']){
    const f=fixture();
    if(change==='node')f.options.nodeVersion='22.13.9';
    if(change==='mode')f.options.environment.REVIEW_MODE='anything';
    if(['python','chrome'].includes(change))f.options.spawn=name=>({status:0,stdout:name===(change==='python'?'python3':'google-chrome-stable')?'private-native-error':'Python 3.12.3\n'});
    await assert.rejects(runHttpsReview({...f.options,action:'preflight'}),error=>error.outcome==='not_attempted'&&!JSON.stringify(error.toJSON()).includes('private'));
    assert.equal(f.calls.length,0);
  }
});

function unavailableChrome(f,result={error:Object.assign(Error('private-chrome-path'),{code:'ENOENT'}),status:null}){
  const probe=f.options.spawn;
  f.options.spawn=(name,args,settings)=>name==='google-chrome-stable'?(f.probes.push({name,args,settings}),result):probe(name,args,settings);
}

test('strict default and explicit strict require Chrome despite environment capability claims',async()=>{
  for(const runtime of [undefined,'strict']){
    const f=fixture();unavailableChrome(f);Object.assign(f.options.environment,{RUNTIME_PROFILE:'native-work',NATIVE_BROWSER_AVAILABLE:'true'});
    await assert.rejects(runHttpsReview({...f.options,runtime,action:'preflight'}),error=>error.code==='tool_unavailable'&&error.outcome==='not_attempted');
    assert.equal(f.calls.length,0);assert.deepEqual(f.probes.map(value=>value.name),['python3','google-chrome-stable']);
  }
});

test('explicit native Work records one bounded sanitized unavailable packaged Chrome probe',async()=>{
  for(const [probe,reason]of [[{error:Object.assign(Error('private-chrome-path'),{code:'ENOENT'}),status:null},'chrome_missing'],
    [{error:Error('private-secret-probe-error'),status:null},'chrome_probe_failed'],[{status:42,stdout:'private-chrome-secret'},'chrome_probe_failed'],
    [{status:0,stdout:'private-invalid-version'},'chrome_invalid_version']]){
    const f=fixture();unavailableChrome(f,probe);f.options.environment.NATIVE_BROWSER_AVAILABLE='true';
    const result=await runHttpsReview({...f.options,runtime:'native-work',action:'preflight'});
    assert.equal(result.runtime_profile,'native-work');assert.equal(result.status,'local_ready');assert.deepEqual(result.tools,['python3']);
    assert.deepEqual(result.packaged_frame,{command_available:false,playback_verified:false,reason});
    assert.equal(f.calls.length,0);assert.deepEqual(f.probes.map(value=>value.name),['python3','google-chrome-stable']);
    assert.ok(f.probes.every(value=>value.settings.timeout===2000&&value.settings.maxBuffer===1024));
    assert.ok(!Object.keys(result).some(key=>/native.*browser/i.test(key)));
    for(const secret of ['private-chrome-path','private-secret-probe-error','private-chrome-secret','private-invalid-version'])assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(f.probes.every(value=>!Object.hasOwn(value.settings.env,'NATIVE_BROWSER_AVAILABLE')));
  }
});

test('actual valid Chrome version is normalized command evidence and never playback proof',async()=>{
  for(const runtime of ['strict','native-work']){
    const f=fixture();unavailableChrome(f,{status:0,stdout:'Google Chrome 154.0.1.1 (Official Build) private-suffix\n'});
    const result=await runHttpsReview({...f.options,runtime,action:'preflight'});
    assert.equal(result.runtime_profile,runtime);assert.deepEqual(result.tools,['python3','google-chrome-stable']);
    assert.deepEqual(result.packaged_frame,{command_available:true,playback_verified:false,version:'154.0.1.1'});
    assert.ok(!JSON.stringify(result).includes('private-suffix'));assert.equal(f.calls.length,0);
  }
});

test('native Work still rejects invalid runtime, Node, Python and immutable source before dispatch',async()=>{
  for(const fault of ['runtime','node','python','source']){
    const f=fixture();unavailableChrome(f);const options={...f.options,runtime:'native-work',action:'preflight'};
    if(fault==='runtime')options.runtime='native-browser-inferred';
    if(fault==='node')options.nodeVersion='22.13.9';
    if(fault==='python')options.spawn=name=>({status:0,stdout:name==='python3'?'private-python-error':'Google Chrome 154.0.1.1'});
    if(fault==='source')writeFileSync(join(f.directory,'evidence/coverage.mjs'),'changed');
    await assert.rejects(runHttpsReview(options),error=>error.outcome==='not_attempted'&&!JSON.stringify(error.toJSON()).includes('private'));
    assert.equal(f.calls.length,0);if(['runtime','source'].includes(fault))assert.equal(f.probes.length,0);
  }
});

test('native Work batch and full scheduled instructions preserve frozen evidence attempts and bootstrap bounds',async()=>{
  for(const mode of ['batch','scheduled']){
    const f=fixture({mode});unavailableChrome(f);const ids=Array.from({length:mode==='batch'?64:4096},(_,i)=>'cccccccc-cccc-4ccc-8ccc-'+String(i).padStart(12,'0'));
    remote(f,{result:mode==='batch'?{...claim,stream_ids:ids}:{...scope,stream_ids:ids}});
    const source=fileURLToPath(new URL('../docs/automations/grok-second-pass/releases/'+RUNTIME_PIN+'/',import.meta.url));
    const promptBytes=readFileSync(join(source,mode==='batch'?'BATCH-LIVE.md':'SWEEP.md')),manifestBytes=readFileSync(join(source,'runtime-manifest.json'));
    const full=promptBytes.toString('utf8'),separator='\n---\n',body=full.slice(full.indexOf(separator)+separator.length);
    const result=await runHttpsReview({...f.options,runtime:'native-work',sourceDirectory:source,expectedPin:RUNTIME_PIN});
    assert.equal(result.runtime_profile,'native-work');assert.equal(result.packaged_frame.reason,'chrome_missing');assert.equal(result.packaged_frame.playback_verified,false);
    assert.equal(result.runtime_files,12);assert.deepEqual(result.stream_ids,ids);assert.equal(result[mode==='batch'?'owner_id':'run_id'],owner);
    assert.equal(result[mode==='batch'?'lease_until':'run_expires_at'],mode==='batch'?claim.lease_until:scope.run_expires_at);
    assert.deepEqual(f.calls.map(call=>call.value.operation),['capabilities',mode==='batch'?'claim_ready':'scope']);assert.equal(f.probes.length,2);
    assert.ok(result.instructions.endsWith(body));assert.deepEqual(readFileSync(join(source,'runtime-manifest.json')),manifestBytes);
    assert.deepEqual(readFileSync(join(source,mode==='batch'?'BATCH-LIVE.md':'SWEEP.md')),promptBytes);
    const heading='Explicit native Work runtime profile';assert.equal(result.instructions.split(heading).length-1,1);
    const overlay=result.instructions.slice(result.instructions.indexOf(heading),result.instructions.indexOf('Owner-authorized YouTube thumbnail grabber workflow'));
    assert.match(overlay,/does not establish native Cloud Browser availability/i);assert.match(overlay,/version.*?does not prove.*?playback/is);
    assert.match(overlay,/live YouTube.*?unresolved visual participation.*?original.*?capture-frame\.mjs.*?once.*?same.*?UUID/is);
    assert.match(overlay,/even when.*?command.*?unavailable/is);assert.match(overlay,/actual.*?capture_unavailable.*?receipt/is);
    assert.match(overlay,/no second.*?attempt/is);assert.match(overlay,/not_applicable.*?missing capability/is);
    assert.match(overlay,/independently verified.*?evidence/is);assert.match(overlay,/unresolved.*?complete=false.*?false finish/is);
    assert.match(overlay,/no.*?install.*?sandbox.*?proxy.*?bypass/is);
    assert.ok(Buffer.byteLength(JSON.stringify({instructions:result.instructions}))<=65536);assert.ok(Buffer.byteLength(JSON.stringify(result))<=262144);
  }
});

test('real CLI missing Chrome fails strict before HTTP and explicit native Work bootstraps through verified TLS CONNECT once',async()=>{
  const f=await nativeFixture({chrome:false});
  try{
    const strict=await f.run();assert.equal(strict.code,1);assert.equal(JSON.parse(strict.stderr).error,'tool_unavailable');assert.equal(strict.stdout,'');
    assert.equal(f.calls.length,0);assert.equal(f.connects.length,0);
    const native=await f.run(['--mode','batch','--runtime','native-work']);assert.equal(native.code,0,native.stderr);assert.equal(native.signal,null);
    const receipt=JSON.parse(native.stdout);assert.equal(receipt.status,'claimed');assert.equal(receipt.runtime_profile,'native-work');
    assert.deepEqual(receipt.packaged_frame,{command_available:false,playback_verified:false,reason:'chrome_missing'});
    assert.equal(receipt.runtime_manifest_sha256,RUNTIME_PIN);assert.equal(receipt.runtime_files,12);assert.deepEqual(receipt.tools,['python3']);
    assert.deepEqual(f.calls.map(call=>call.value.operation),['capabilities','claim_ready']);assert.equal(f.connects.length,2);
    assert.equal(f.calls[1].value.owner_id,receipt.owner_id);assert.ok(!native.stdout.includes('private-native-fixture-token'));
    assert.equal(readFileSync(f.probeLog,'utf8').trim().split('\n').length,2,'Python executed once per invocation; no Chrome alias exists');
  }finally{await f.close();}
});

test('CLI profile selection is explicit and unknown missing or duplicate runtime arguments cannot execute preparation',async()=>{
  for(const args of [['--mode','batch','--runtime'],['--mode','batch','--runtime','unsupported'],['--mode','batch','--runtime','native-work','--runtime','strict']]){
    let prepared=0,diagnostic='';const stderr=new Writable({write(bytes,_encoding,callback){diagnostic+=bytes;callback();}});
    assert.equal(await runHttpsReviewCli({args,stderr,prepare:()=>{prepared++;return {};}}),1);assert.equal(prepared,0);assert.equal(JSON.parse(diagnostic).error,'arguments_invalid');
  }
  for(const runtime of ['strict','native-work']){
    let selected,output='';const stdout=new Writable({write(bytes,_encoding,callback){output+=bytes;callback();}});
    assert.equal(await runHttpsReviewCli({args:['--mode','batch','--runtime',runtime,'--preflight'],stdout,prepare:options=>{selected=options;return {status:'local_ready'};}}),0);
    assert.equal(selected.runtime,runtime);assert.equal(selected.action,'preflight');assert.equal(JSON.parse(output).status,'local_ready');
  }
});
