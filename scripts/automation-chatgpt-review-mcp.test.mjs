import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,realpathSync,renameSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Writable} from 'node:stream';
import {spawn,execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {runNativeMcpReview,createNativeMcpIpc} from './automation-chatgpt-review-mcp.mjs';
const root=realpathSync(mkdtempSync(join(tmpdir(),'native-mcp-driver-')));after(()=>rmSync(root,{recursive:true,force:true}));
const secret='synthetic-PRIVATE-managed-MCP-fixture-only-value';
const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',batch='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',host='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const instant=Date.parse('2026-10-05T00:00:00Z');let sequence=0;
const operations=['capabilities','scope','read','lookup_identities','find_collaborators','classification','mutate','create_event','upsert_twitch'];
const caps=mode=>({role:mode==='batch'?'cursor_batch_reviewer':'grok_second_pass',storage:'postgres',mode:'write',ready:true,evidence_reads:true,
  operations:mode==='batch'?[...operations,'claim_ready','finish']:operations,max_scope_streams:mode==='batch'?64:4096,max_mutations:48,max_event_members:64,max_twitch_evidence_bytes:8192});
function fixture(mode='batch'){
  const calls=[],probes=[];let uuids=0;
  const options={mode,destinationRoot:join(root,'installed-'+(++sequence)),environment:{PATH:'/owned-fixture',HOME:root,CURSOR_REVIEW_TOKEN:secret,SCHEDULED_REVIEW_TOKEN:secret,REVIEW_MODE:'write'},nodeVersion:'24.19.0',now:()=>instant,
    randomUUID:()=>{uuids++;return owner;},spawn:(name)=>{probes.push(name);return name==='python3'?{status:0,stdout:'Python 3.12.14\n'}:{error:{code:'ENOENT'},status:null};},
    invokeTool:async(name,args)=>{calls.push({name,args});const result=name==='review_capabilities'?caps(mode):mode==='batch'?{status:'claimed',batch_id:batch,stream_ids:[host],lease_until:'2026-10-05T00:30:00Z'}:{stream_ids:[host],observed_at:'2026-10-05T00:00:00Z',run_expires_at:'2026-10-05T01:00:00Z'};
      return {resultType:'complete',content:[{type:'text',text:'Completed'}],structuredContent:{protocol:mode==='batch'?'tsukimi-cursor-review/v1':'tsukimi-scheduled-review/v1',result}};}};
  return {options,calls,probes,get uuids(){return uuids;}};
}
test('native startup uses exactly two managed tools and one original UUID without shell credentials',async()=>{
  for(const mode of ['batch','scheduled']){
    const f=fixture(mode),result=await runNativeMcpReview(f.options);
    assert.equal(result.protocol,'tsukimi-chatgpt-review-driver/native-mcp-v1');assert.equal(result.transport,'managed_mcp');assert.equal(result.gateway_verified,true);
    assert.deepEqual(f.calls,[{name:'review_capabilities',args:{}},{name:mode==='batch'?'review_claim_ready':'review_scope',args:mode==='batch'?{owner_id:owner}:{run_id:owner}}]);
    assert.equal(f.uuids,1);assert.deepEqual(f.probes,['python3','google-chrome-stable']);assert.deepEqual(result.stream_ids,[host]);
    assert.match(result.instructions,/Native managed MCP transport/);assert.match(result.instructions,/capture-frame\.mjs once/);assert.match(result.instructions,/youtube-thumbnail-grabber\.com/);
    assert.match(result.instructions,/cursor-evidence:v1/);assert.match(result.instructions,/review-reliability:v1/);assert.ok(!JSON.stringify(result).includes(secret));
  }
});
test('missing managed adapter refuses before installation or probes',async()=>{
  const f=fixture();await assert.rejects(runNativeMcpReview({...f.options,invokeTool:undefined}),error=>error.code==='managed_mcp_unavailable'&&error.outcome==='not_attempted');assert.equal(f.probes.length,0);assert.equal(f.uuids,0);
});
test('preflight preserves frozen integrity and availability with zero native calls',async()=>{
  const f=fixture();const result=await runNativeMcpReview({...f.options,action:'preflight',invokeTool:undefined});assert.equal(result.status,'local_ready');assert.equal(result.gateway_verified,false);assert.equal(f.calls.length,0);assert.equal(f.uuids,0);assert.equal(result.packaged_frame.command_available,false);
});
test('wrong role and managed tool errors cannot silently create a new scope',async()=>{
  for(const response of [{isError:true,content:[{type:'text',text:'SECRET'}]},{structuredContent:{protocol:'wrong',result:caps('batch')}},{structuredContent:{protocol:'tsukimi-cursor-review/v1',result:caps('scheduled')}}]){
    const f=fixture();f.options.invokeTool=async(name,args)=>{f.calls.push({name,args});return response;};await assert.rejects(runNativeMcpReview(f.options),error=>!JSON.stringify(error).includes('SECRET'));assert.equal(f.calls.length,1);assert.equal(f.uuids,0);
  }
});
test('uncertain managed claim retains original owner and never replays',async()=>{
  const f=fixture(),invoke=f.options.invokeTool;f.options.invokeTool=async(name,args)=>{if(name==='review_claim_ready'){f.calls.push({name,args});throw new Error('SECRET private token');}return invoke(name,args);};
  await assert.rejects(runNativeMcpReview(f.options),error=>error.outcome==='unknown'&&error.owner_id===owner&&!JSON.stringify(error).includes('SECRET'));assert.equal(f.calls.length,2);assert.equal(f.uuids,1);
});
function ipcFixture(){const directory=join(root,'ipc-'+(++sequence));mkdirSync(directory,{mode:0o700});const lines=[];const stdout=new Writable({write(chunk,_enc,done){lines.push(String(chunk));done();}});return {directory,lines,stdout};}
test('finite IPC passes only exact native tool arguments and accepts its matching response once',async()=>{
  const f=ipcFixture(),ipc=createNativeMcpIpc({directory:f.directory,mode:'batch',stdout:f.stdout});
  const pending=ipc('review_capabilities',{}, {deadlineMs:20000});await new Promise(resolve=>setImmediate(resolve));const request=JSON.parse(f.lines[0]);
  assert.deepEqual(request.arguments,{});assert.equal(request.name,'review_capabilities');assert.ok(!JSON.stringify(request).includes('TOKEN'));
  const value={structuredContent:{protocol:'tsukimi-cursor-review/v1',result:caps('batch')}};
  writeFileSync(request.response_path,JSON.stringify({request_id:request.request_id,name:request.name,result:value}),{mode:0o600});assert.deepEqual(await pending,value);
  assert.throws(()=>createNativeMcpIpc({directory:f.directory,mode:'batch',stdout:f.stdout}),/already_started/);
});
test('IPC refuses response mismatch and symbolic-link response without a second request',async()=>{
  for(const kind of ['mismatch','symlink']){
    const f=ipcFixture(),ipc=createNativeMcpIpc({directory:f.directory,mode:'batch',stdout:f.stdout});const pending=ipc('review_capabilities',{}, {deadlineMs:20000});await new Promise(resolve=>setImmediate(resolve));const request=JSON.parse(f.lines[0]);
    const text=JSON.stringify({request_id:kind==='mismatch'?'wrong':request.request_id,name:request.name,result:{structuredContent:{}}});
    if(kind==='symlink'){const other=join(root,'linked-'+sequence);writeFileSync(other,text,{mode:0o600});symlinkSync(other,request.response_path);}else writeFileSync(request.response_path,text,{mode:0o600});
    await assert.rejects(pending,error=>error.code==='managed_mcp_response_invalid');assert.equal(f.lines.length,1);
  }
});
test('IPC rejects an owned FIFO response before open can block the original deadline',{timeout:8000},async()=>{
  const f=ipcFixture(),module=new URL('./automation-chatgpt-review-mcp.mjs',import.meta.url).href;
  const childSource=`import {createNativeMcpIpc} from ${JSON.stringify(module)};
const ipc=createNativeMcpIpc({directory:process.argv[1],mode:'batch'});
try{await ipc('review_capabilities',{}, {deadlineMs:20000});process.exitCode=2;}
catch(error){process.stderr.write(JSON.stringify({code:error.code,outcome:error.outcome})+'\\n');process.exitCode=error.code==='managed_mcp_response_invalid'?0:3;}`;
  const environment={PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C',TZ:'UTC'};
  const child=spawn(process.execPath,['--input-type=module','-e',childSource,f.directory],{env:environment,stdio:['ignore','pipe','pipe']});
  let output='',diagnostic='',requests=0,created=false,timedOut=false,observerError,timer;
  const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
  child.stdout.on('data',chunk=>{
    try{
      output+=String(chunk);assert.ok(Buffer.byteLength(output)<=2048);
      const lines=output.trimEnd().split('\n');
      if(output.endsWith('\n')&&!created){
        assert.equal(lines.length,1);const request=JSON.parse(lines[0]);
        assert.equal(request.protocol,'tsukimi-native-mcp-ipc/v1');assert.equal(request.name,'review_capabilities');
        assert.deepEqual(request.arguments,{});assert.equal(request.response_path,join(f.directory,'response-1.json'));
        requests++;execFileSync('/usr/bin/mkfifo',['-m','600',request.response_path],{env:environment,timeout:1000,stdio:'ignore'});created=true;
      }
    }catch(error){observerError=error;child.kill('SIGKILL');}
  });
  child.stderr.on('data',chunk=>{diagnostic+=String(chunk);if(Buffer.byteLength(diagnostic)>2048){observerError=new Error('FIFO child diagnostic limit');child.kill('SIGKILL');}});
  try{
    timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},3000);
    const outcome=await closed;
    if(observerError)throw observerError;
    assert.equal(created,true,'owned FIFO must exist before judging the file guard');assert.equal(requests,1);
    assert.equal(timedOut,false,'IPC blocked opening FIFO before its regular-file guard and deadline');
    assert.deepEqual(outcome,{code:0,signal:null});assert.deepEqual(JSON.parse(diagnostic),{code:'managed_mcp_response_invalid',outcome:'unknown'});
    assert.equal(output.trimEnd().split('\n').length,1,'invalid response must never emit another startup request');
  }finally{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;}
});
test('IPC cancels a pending call honestly and prevents other operations or swapped modes',async()=>{
  const f=ipcFixture(),ipc=createNativeMcpIpc({directory:f.directory,mode:'batch',stdout:f.stdout}),controller=new AbortController();
  const pending=ipc('review_capabilities',{}, {deadlineMs:20000,signal:controller.signal});await new Promise(resolve=>setImmediate(resolve));controller.abort();await assert.rejects(pending,error=>error.code==='managed_mcp_cancelled');
  await assert.rejects(ipc('review_scope',{run_id:owner},{deadlineMs:20000}),error=>error.code==='managed_mcp_sequence_invalid');
  assert.equal(f.lines.length,1);assert.ok(readFileSync(join(f.directory,'startup.json'),'utf8').includes('native-mcp-ipc/v1'));
});
test('native callback deadline is enforced even when the callback ignores it, without replaying the original owner',async(context)=>{
  context.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),original=f.options.invokeTool;let started,toolSignal;
  const reached=new Promise(resolve=>{started=resolve;});
  f.options.invokeTool=async(name,args,settings)=>{
    if(name==='review_capabilities')return original(name,args);
    f.calls.push({name,args});toolSignal=settings.signal;started();return new Promise(()=>{});
  };
  const pending=runNativeMcpReview(f.options).then(()=>({success:true}),error=>({error}));
  await reached;context.mock.timers.tick(20001);
  const outcome=await Promise.race([pending,new Promise(resolve=>setImmediate(()=>resolve({hung:true})))]);
  assert.equal(outcome.error?.outcome,'unknown');assert.equal(outcome.error?.owner_id,owner);
  assert.equal(toolSignal?.aborted,true);assert.equal(f.calls.length,2);assert.equal(f.uuids,1);
});
test('IPC bounds the actual FD read when a response grows after its initial stat',async()=>{
  const f=ipcFixture(),ipc=createNativeMcpIpc({directory:f.directory,mode:'batch',stdout:f.stdout});
  const pending=ipc('review_capabilities',{}, {deadlineMs:20000});await new Promise(resolve=>setImmediate(resolve));
  const request=JSON.parse(f.lines[0]);writeFileSync(request.response_path,JSON.stringify({request_id:request.request_id,name:request.name,result:{structuredContent:{}}}),{mode:0o600});
  const originalStat=fs.fstatSync,originalRead=fs.readFileSync,originalReadSync=fs.readSync;let append=true,actualRead=0;
  fs.fstatSync=(file,...args)=>{const stat=originalStat(file,...args);if(append){append=false;fs.appendFileSync(request.response_path,Buffer.alloc(1048576,32));}return stat;};
  fs.readFileSync=(file,...args)=>{const bytes=originalRead(file,...args);if(typeof file==='number')actualRead+=bytes.length;return bytes;};
  fs.readSync=(...args)=>{const count=originalReadSync(...args);actualRead+=count;return count;};syncBuiltinESMExports();
  try{await assert.rejects(pending,error=>error.code==='managed_mcp_response_invalid');assert.ok(actualRead>0&&actualRead<=65536+1025,'read must stay within the fixed byte cap');assert.equal(f.lines.length,1);}
  finally{fs.fstatSync=originalStat;fs.readFileSync=originalRead;fs.readSync=originalReadSync;syncBuiltinESMExports();}
});
test('real CLI unavailable output stays quiet and output loss retains the original IPC owner without replay',{timeout:15000},async()=>{
  for(const failOutput of [false,true]){
    const directory=join(root,'cli-unavailable-'+(++sequence));mkdirSync(directory,{mode:0o700});
    const ipcDirectory=join(directory,'ipc');mkdirSync(ipcDirectory,{mode:0o700});
    const module=new URL('./automation-chatgpt-review-mcp.mjs',import.meta.url).href;
    const source=`import {runNativeMcpReviewCli} from ${JSON.stringify(module)};
import {Writable} from 'node:stream';
const output=new Writable({write(bytes,_encoding,callback){
  const value=JSON.parse(String(bytes));
  if(value.protocol==='tsukimi-native-mcp-ipc/v1'||!${failOutput})process.stdout.write(bytes,callback);
  else queueMicrotask(()=>callback(Error('synthetic-private-output-failure')));
}});
process.exitCode=await runNativeMcpReviewCli({args:['--mode','batch','--ipc-dir',process.argv[1]],stdout:output});`;
    const child=spawn(process.execPath,['--input-type=module','-e',source,ipcDirectory],{
      env:{PATH:'/usr/bin:/bin',HOME:directory,TMPDIR:directory,LANG:'C',LC_ALL:'C',TZ:'UTC'},stdio:['ignore','pipe','pipe'],
    });
    const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
    let buffer='',diagnostic='',observed=[],receipt,timedOut=false,observerError,timer;
    child.stdout.on('data',chunk=>{
      try{
        buffer+=String(chunk);assert.ok(Buffer.byteLength(buffer)<=8192);
        for(let end;(end=buffer.indexOf('\n'))!==-1;){
          const value=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
          if(value.protocol==='tsukimi-native-mcp-ipc/v1'){
            observed.push({name:value.name,args:value.arguments});assert.ok(observed.length<=2);
            assert.equal(value.response_path,join(ipcDirectory,'response-'+observed.length+'.json'));
            const result=value.name==='review_capabilities'?caps('batch'):{status:'unavailable'};
            const pending=value.response_path+'.pending';
            writeFileSync(pending,JSON.stringify({request_id:value.request_id,name:value.name,result:{
              resultType:'complete',content:[{type:'text',text:'Completed'}],structuredContent:{protocol:'tsukimi-cursor-review/v1',result},
            }}),{mode:0o600});
            renameSync(pending,value.response_path);
          }else{assert.equal(receipt,undefined);receipt=value;}
        }
      }catch(error){observerError=error;child.kill('SIGKILL');}
    });
    child.stderr.on('data',chunk=>{diagnostic+=String(chunk);if(Buffer.byteLength(diagnostic)>4096){observerError=new Error('CLI diagnostic limit');child.kill('SIGKILL');}});
    try{
      timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},5000);
      const outcome=await closed;if(observerError)throw observerError;
      assert.equal(timedOut,false);assert.equal(buffer,'');
      assert.equal(observed.length,2);assert.deepEqual(observed[0],{name:'review_capabilities',args:{}});
      assert.equal(observed[1].name,'review_claim_ready');assert.deepEqual(Object.keys(observed[1].args),['owner_id']);
      assert.match(observed[1].args.owner_id,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      if(failOutput){
        assert.deepEqual(outcome,{code:3,signal:null});assert.equal(receipt,undefined);
        assert.deepEqual(JSON.parse(diagnostic),{protocol:'tsukimi-chatgpt-review-driver/native-mcp-v1',status:'blocked',error:'receipt_output_failed',outcome:'unknown',retry:false,owner_id:observed[1].args.owner_id});
      }else{
        assert.deepEqual(outcome,{code:0,signal:null});assert.equal(diagnostic,'');
        assert.equal(receipt.status,'unavailable');assert.equal(receipt.transport,'managed_mcp');assert.equal(receipt.research_started,false);
        for(const key of ['owner_id','run_id','batch_id','stream_ids','instructions'])assert.equal(Object.hasOwn(receipt,key),false);
      }
    }finally{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await closed;rmSync(directory,{recursive:true,force:true});}
  }
});
