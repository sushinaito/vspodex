import {expect,it,vi} from 'vitest';
import {ReviewDeferred} from './errors';
import {readClaudeCorrectionContext} from './correction-dispatch';
import {createClaudeMessages} from './claude-messages';
import {createClaudeReviewDriver} from './claude-review-driver';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-runtime').catch(()=>({}));
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),sourceHash='a'.repeat(64),wall=Date.parse('2026-10-08T04:00:00Z');
function fixture(){
 let runHook:((driver:any)=>Promise<void>)|undefined;
 const profile=vi.fn(()=>({commit:'b'.repeat(40),manifestSha256:'c'.repeat(64),sourceHash,system:'Eight immutable v0 sources',fileHashes:{}})),begins:any[]=[],drivers:any[]=[],messages:any[]=[];
 const life={peekWork:vi.fn(async()=>true),claim:vi.fn(async(o:any)=>({status:'claimed',runId:o.runId,ownerId:o.ownerId,leaseUntil:o.deadlineMs,records:[{stream_id:id(2),phase:'live',host_revision:'d'.repeat(32),phase_advanced:false}]})),evidence:vi.fn(async(..._args:any[])=>({status:'evidence',host_revision:'d'.repeat(32),title:'Synthetic',chips:[]})),lookupIdentities:vi.fn(async()=>({status:'identities',matches:[]})),recordCase:vi.fn(async(..._args:any[])=>({status:'recorded'})),finish:vi.fn(async()=>({status:'recorded'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
 const budget={beginRun:vi.fn(async(o:any)=>{begins.push(o);return {status:'admitted',runId:o.runId,role:o.role,startedMs:wall,deadlineMs:o.runExpiresAt};}),endRun:vi.fn(async()=>({status:'ended'})),reserve:vi.fn(),settle:vi.fn(),status:()=>({pending:0}),whenIdle:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
 const corrections:any={call:vi.fn(async()=>({host_revision:'d'.repeat(32),collaborator:null})),status:()=>({pending:0,inhibited:false,busy:false,closed:false}),whenIdle:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
 corrections.callClaude=vi.fn(async(_context:any,name:any,input:any)=>corrections.call(name,input)) as any;
 const health={observe:vi.fn(async()=>({status:'observed'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
 const factories={profile,lifecycle:vi.fn(()=>life),budget:vi.fn(()=>budget),health:vi.fn(()=>health),messages:vi.fn((o:any)=>{messages.push(o);return {send:vi.fn(),attemptEvidence:()=>null,attemptExecution:()=>null,status:()=>({pending:0,inhibited:false}),whenIdle:vi.fn(async()=>{})};}),driver:vi.fn((o:any)=>{drivers.push(o);return {run:vi.fn(async()=>{await runHook?.(o);return{status:'end_turn',complete:false,knownTerminal:true,physicalPending:false,attempts:1,toolCalls:0};}),status:()=>({pending:0,inhibited:false}),whenIdle:vi.fn(async()=>{})};})};
 const options={binding:{prepare:vi.fn(),batch:vi.fn()},identity:{catalogHash:'e'.repeat(64),snapshotId:'fixture'},environment:{CLAUDE_REVIEW_ENABLED:'on',CLAUDE_API_KEY:'inert-fixture-key',CLAUDE_REVIEW_WORKER_ID:id(1),CLAUDE_REVIEW_GENERATION:'f'.repeat(32)},reviewWrites:'on',sourceRoot:'/fixture',build:{commit:'b'.repeat(40),dirty:false},corrections,factories,now:()=>wall,monotonic:()=>1000};
 return {options,profile,life,budget,health,corrections,factories,begins,drivers,messages,setRunHook:(value:typeof runHook)=>{runHook=value;}};
}
it('v0 OFF and key presence alone do not construct stores, read sources or change the interim dispatcher',async()=>{
 for(const flag of [undefined,'','off']){const f=fixture();f.options.environment.CLAUDE_REVIEW_ENABLED=flag as any;const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();await r.tick();await r.close();expect(f.profile).not.toHaveBeenCalled();expect(f.factories.lifecycle).not.toHaveBeenCalled();expect(f.factories.budget).not.toHaveBeenCalled();expect(f.corrections.close).not.toHaveBeenCalled();}
});
it('executes one sealed current-native original through the existing driver without ordinary scheduling or random replacement IDs',async()=>{
 vi.useFakeTimers();try{
  const f=fixture(),selected={status:'ready',logicalRunId:id(40),kernelRunId:id(41),ownerId:id(42),deadlineMs:wall+240000,scopes:[{streamId:id(2),phase:'live',hostRevision:'d'.repeat(32)}]};
  const store={selectIntent:vi.fn(async()=>selected),finish:vi.fn(async()=>({status:'closed'})),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
  const runtime=implementation.createClaudeReviewRuntime({...f.options,currentAcceptance:{processNonce:id(50),store},environment:{...f.options.environment,CLAUDE_REVIEW_ENABLED:'off',CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'}});
  await runtime.wake();await runtime.tick();expect(f.begins).toEqual([]);expect(f.life.peekWork).not.toHaveBeenCalled();
  const start=runtime.start();expect(runtime.start()).toBe(start);expect(store.selectIntent).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(300000);await start;
  expect(store.selectIntent).toHaveBeenCalledTimes(1);expect(f.begins).toHaveLength(1);expect(f.begins[0].runId).toBe(id(40));
  expect(f.life.claim).toHaveBeenCalledWith({logicalRunId:id(40),runId:id(41),ownerId:id(42),deadlineMs:wall+240000});
  expect(f.messages[0].authority).toMatchObject({runId:id(40),kernelRunId:id(41),ownerId:id(42)});expect(f.drivers).toHaveLength(1);
  expect(f.budget.endRun).toHaveBeenCalledWith({runId:id(40),outcome:'known'});expect(store.finish).toHaveBeenCalledWith({original:{logicalRunId:id(40),runId:id(41),ownerId:id(42),deadlineMs:wall+240000},outcome:'known'});
  await runtime.wake();await runtime.tick();await runtime.start();expect(f.begins).toHaveLength(1);await runtime.close();expect(f.corrections.close).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
it('retains current selection uncertainty once and closes without a replacement run or ordinary fallback',async()=>{
 vi.useFakeTimers();try{
  const f=fixture(),store={selectIntent:vi.fn(async()=>({status:'unknown'})),finish:vi.fn(async()=>({status:'retained'})),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:true}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
  const r=implementation.createClaudeReviewRuntime({...f.options,currentAcceptance:{processNonce:id(50),store},environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'}});
  const start=r.start();await vi.advanceTimersByTimeAsync(300000);await start;expect(store.stop).toHaveBeenCalledWith('native_intent_unknown');expect(f.begins).toEqual([]);expect(r.status()).toMatchObject({state:'unknown',inhibited:true,processNonce:id(50)});
  await r.start();await r.wake();await r.tick();expect(store.selectIntent).toHaveBeenCalledTimes(1);expect(f.life.peekWork).not.toHaveBeenCalled();await r.close();
 }finally{vi.useRealTimers();}
});
it('accepts a native deadline sampled during selection while retaining the original pre-select monotonic horizon',async()=>{
 vi.useFakeTimers();try{
  const f=fixture();let w=wall,m=1000;f.options.now=()=>w;f.options.monotonic=()=>m;
  const selected={status:'ready',logicalRunId:id(40),kernelRunId:id(41),ownerId:id(42),deadlineMs:wall+241000,scopes:[{streamId:id(2),phase:'live',hostRevision:'d'.repeat(32)}]},store={selectIntent:vi.fn(async()=>{w+=1000;m+=1000;return selected;}),finish:vi.fn(async()=>({status:'closed'})),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
  f.budget.beginRun.mockImplementation(async(o:any)=>{f.begins.push(o);return {status:'admitted',runId:o.runId,role:'batch',startedMs:w,deadlineMs:o.runExpiresAt};});
  const r=implementation.createClaudeReviewRuntime({...f.options,currentAcceptance:{processNonce:id(50),store},environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'}}),start=r.start();await vi.advanceTimersByTimeAsync(300000);await start;
  expect(f.drivers).toHaveLength(1);expect(f.drivers[0].monotonicDeadline).toBe(241000);expect(f.begins[0].runExpiresAt).toBe(selected.deadlineMs);expect(store.finish).toHaveBeenCalledWith(expect.objectContaining({outcome:'known'}));await r.close();
 }finally{vi.useRealTimers();}
});
it('retains a current run with no actual lifecycle claim instead of declaring native acceptance known',async()=>{
 vi.useFakeTimers();try{
  const f=fixture(),selected={status:'ready',logicalRunId:id(40),kernelRunId:id(41),ownerId:id(42),deadlineMs:wall+240000,scopes:[{streamId:id(2),phase:'live',hostRevision:'d'.repeat(32)}]},store={selectIntent:vi.fn(async()=>selected),finish:vi.fn(async()=>({status:'closed'})),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
  f.life.claim.mockResolvedValue({status:'empty'} as any);const r=implementation.createClaudeReviewRuntime({...f.options,currentAcceptance:{processNonce:id(50),store},environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'}}),start=r.start();await vi.advanceTimersByTimeAsync(300000);await start;
  expect(f.messages).toEqual([]);expect(f.budget.endRun).toHaveBeenCalledWith({runId:id(40),outcome:'known'});expect(store.finish).not.toHaveBeenCalled();expect(store.stop).toHaveBeenCalledWith('known_current_scope_unavailable');expect(r.status()).toMatchObject({state:'denied',inhibited:true,reason:'known_current_scope_unavailable'});await r.close();
 }finally{vi.useRealTimers();}
});
it('refuses current tool authority at the original pre-selection wall boundary without extending it to the native sample',async()=>{
 vi.useFakeTimers();try{
  const f=fixture();let w=wall,m=1000,valid:unknown;f.options.now=()=>w;f.options.monotonic=()=>m;
  const selected={status:'ready',logicalRunId:id(40),kernelRunId:id(41),ownerId:id(42),deadlineMs:wall+241000,scopes:[{streamId:id(2),phase:'live',hostRevision:'d'.repeat(32)}]},store={selectIntent:vi.fn(async()=>{w+=1000;m+=1000;return selected;}),finish:vi.fn(async()=>({status:'closed'})),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
  f.budget.beginRun.mockImplementation(async(o:any)=>({status:'admitted',runId:o.runId,role:'batch',startedMs:w,deadlineMs:o.runExpiresAt}));
  f.setRunHook(async d=>{w=wall+240001;valid=d.validateTool({name:'review_snapshot',arguments:{stream_id:id(2)},rpcId:'late-wall'});});
  const r=implementation.createClaudeReviewRuntime({...f.options,currentAcceptance:{processNonce:id(50),store},environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'}}),start=r.start();await vi.advanceTimersByTimeAsync(300000);await start;
  expect(valid).toBe(false);expect(f.corrections.callClaude).not.toHaveBeenCalled();expect(store.finish).not.toHaveBeenCalledWith(expect.objectContaining({outcome:'known'}));await r.close();
 }finally{vi.useRealTimers();}
});
it('does not re-arm a startup grace or select an intent after current composition has closed',async()=>{
 vi.useFakeTimers();try{
  const f=fixture(),store={selectIntent:vi.fn(async()=>({status:'denied'})),finish:vi.fn(async()=>({status:'retained'})),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:false}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
  const r=implementation.createClaudeReviewRuntime({...f.options,currentAcceptance:{processNonce:id(50),store},environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'}});await r.close();const pending=r.start();let settled=false;void pending.then(()=>{settled=true;});await Promise.resolve();await Promise.resolve();expect(settled).toBe(true);expect(vi.getTimerCount()).toBe(0);expect(store.selectIntent).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
it('keeps the current live correction authority after auditing a missed scheduled sibling of the same stream',async()=>{
 const f=fixture(),revision='d'.repeat(32),contexts:string[]=[];
 f.life.claim.mockImplementation(async(o:any)=>({status:'claimed',runId:o.runId,ownerId:o.ownerId,leaseUntil:o.deadlineMs,records:[{stream_id:id(2),phase:'live',host_revision:revision,phase_advanced:false},{stream_id:id(2),phase:'scheduled',host_revision:revision,phase_advanced:true}]} as any));
 f.life.evidence.mockImplementation(async(_o:any,args:any)=>args.phase==='scheduled'?{status:'missed_schedule_phase'}:{status:'evidence',stream_id:id(2),phase:'live',host_revision:revision,title:'Synthetic',chips:[]} as any);
 f.life.lookupIdentities.mockResolvedValue({status:'identities',ambiguous:false,matches:[{id:id(3),review_status:'approved'}]} as any);
 let snapshot=0;f.corrections.callClaude=vi.fn(async(context:any,name:any,args:any)=>{const tuple=readClaudeCorrectionContext(context,name,args);contexts.push(tuple.phase);if(tuple.phase!=='live')throw Error('wrong original phase');if(name==='review_collaborator')return {status:'applied'};return {host_revision:revision,collaborator:++snapshot===1?null:{matched_channel_id:id(3),external_streamer_id:null,review_status:'approved'}};});
 f.setRunHook(async d=>{for(const tool of [{name:'review_evidence',arguments:{stream_id:id(2)}},{name:'review_identity_lookup',arguments:{stream_id:id(2),id:id(3)}},{name:'review_snapshot',arguments:{stream_id:id(2),raw_name:'Guest'}},{name:'review_collaborator',arguments:{stream_id:id(2),host_revision:revision,raw_name:'Guest',expected:null,value:{matched_channel_id:id(3),external_streamer_id:null,review_status:'approved'},reason:'Actual retained text and identity'}}])await d.callTool({...tool,rpcId:'original-'+tool.name});});
 const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(contexts).toEqual(['live','live','live']);expect(f.life.recordCase).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({phase:'scheduled',outcome:'missed'}));expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'known'});expect(r.status().inhibited).toBe(false);await r.close();
});
it('counts the first actually dispatched and settled refusal or max_tokens as a known health error without granting removal proof',async()=>{
 for(const stop of ['refusal','max_tokens']){
  const f=fixture(),calls:any[]=[],clients:any[]=[];
  f.budget.reserve.mockImplementation(async(input:any)=>({...input,status:'admitted',day:'2026-10-08',startedMs:wall,reservedMicroUsd:4040960}));f.budget.settle.mockResolvedValue({status:'settled',actualMicroUsd:300});
  f.factories.messages=vi.fn((o:any)=>{const client=createClaudeMessages({...o,fetchImpl:async(_url:any,init:any)=>{calls.push(init);return new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content:[{type:'text',text:'Known paid incomplete'}],stop_reason:stop,usage:{input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}}}),{headers:{'content-type':'application/json'}});}});clients.push(client);return client;}) as any;
  f.factories.driver=vi.fn((o:any)=>createClaudeReviewDriver(o)) as any;
  const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(calls).toHaveLength(1);expect(f.budget.settle).toHaveBeenCalledTimes(1);expect(f.health.observe).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'error',reason:'provider_error'});expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'known'});expect(clients[0].status().inhibited).toBe(false);expect(clients[0].attemptEvidence(f.budget.reserve.mock.calls[0]![0].attemptId)).toBeNull();await r.close();
 }
});
it('persists a byte-bounded Japanese pending reason through the original lifecycle receipt',async()=>{
 const f=fixture();f.setRunHook(async d=>d.onResponse({attemptId:id(60),response:{status:'response',stopReason:'end_turn',content:[{type:'text',text:JSON.stringify({protocol:'claude-collab-v0-report',cases:[{stream_id:id(2),phase:'live',host_revision:'d'.repeat(32),status:'pending',reason:'未確認'.repeat(100),participation_resolved:false,evidence_refs:[],partners:[],unresolved:['partial evidence']}]})}],usage:{}}}));
 f.life.recordCase.mockImplementation(async(_o:any,record:any)=>{expect(Buffer.byteLength(record.reason)).toBeLessThanOrEqual(400);expect(Buffer.byteLength(record.report)).toBeLessThanOrEqual(8192);return {status:'recorded'};});
 const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(f.life.recordCase).toHaveBeenCalledTimes(1);expect(f.life.recordCase.mock.calls[0]![1].reason).toContain('未確認');expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'known'});await r.close();
});
it('reserves correction audit capacity before each write and keeps overflow pending without dispatching the refused proposal',async()=>{
 const f=fixture(),revision='d'.repeat(32),value={matched_channel_id:id(3),external_streamer_id:null,review_status:'approved'},writes:any[]=[];let current:any=null,capacityDenied=false;
 f.life.evidence.mockResolvedValue({status:'evidence',stream_id:id(2),phase:'live',host_revision:revision,title:'Synthetic',chips:[]} as any);f.life.lookupIdentities.mockResolvedValue({status:'identities',ambiguous:false,matches:[{id:id(3),review_status:'approved'}]} as any);
 f.corrections.callClaude=vi.fn(async(_context:any,name:any,input:any)=>{if(name==='review_collaborator'){writes.push(input);current=value;return {status:'applied',changed:1};}return {host_revision:revision,collaborator:current};});
 f.setRunHook(async d=>{await d.callTool({name:'review_evidence',arguments:{stream_id:id(2)},rpcId:'evidence'});await d.callTool({name:'review_identity_lookup',arguments:{stream_id:id(2),id:id(3)},rpcId:'identity'});for(let n=0;n<20;n++){
  await d.callTool({name:'review_snapshot',arguments:{stream_id:id(2),raw_name:'Guest'},rpcId:'snapshot'+n});const before=writes.length,receipt=await d.callTool({name:'review_collaborator',arguments:{stream_id:id(2),host_revision:revision,raw_name:'Guest',expected:current,value,reason:'Verified retained evidence'},rpcId:'write'+n});
  if(receipt.structuredContent.result.reason==='correction_audit_capacity'){capacityDenied=true;expect(writes).toHaveLength(before);break;}
 }});
 const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(capacityDenied).toBe(true);expect(writes.length).toBeGreaterThan(0);const reports=f.life.recordCase.mock.calls.map((args:any)=>args[1]).filter((r:any)=>r.phase==='live');expect(reports).toHaveLength(1);expect(reports[0].outcome).toBe('pending');expect(JSON.parse(reports[0].report).corrections).toHaveLength(writes.length);await r.close();
});
it('does not admit or infer while the existing interim dispatcher is closed or inhibited',async()=>{
 for(const fault of ['closed','inhibited']){const f=fixture();f.corrections.status=()=>({pending:0,busy:false,closed:fault==='closed',inhibited:fault==='inhibited'})as any;const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();await r.tick();expect(f.begins).toEqual([]);expect(f.messages).toEqual([]);await r.close();expect(f.corrections.close).not.toHaveBeenCalled();}
});
it('empty original work dispatches no model and closes only its known logical run',async()=>{
 const f=fixture();f.life.peekWork.mockResolvedValue(false);const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(f.factories.lifecycle).toHaveBeenCalledWith(f.options.binding,expect.objectContaining({replayRetention:true}));expect(f.factories.budget).toHaveBeenCalledWith(f.options.binding,expect.objectContaining({replayRetention:true,releaseAccounting:true}));expect(f.messages).toEqual([]);expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'known'});expect(f.health.observe).not.toHaveBeenCalled();await r.close();
});
it('retains one private lifecycle scope and exposes only the five existing v0 evidence/collaborator tools',async()=>{
 const f=fixture();f.setRunHook(async d=>{expect(d.validateTool({name:'review_evidence',arguments:{stream_id:id(2)},rpcId:'valid'})).toBe(true);expect(d.validateTool({name:'review_evidence',arguments:{stream_id:id(9)},rpcId:'wrong'})).toBe(false);expect(d.validateTool({name:'review_mutate',arguments:{},rpcId:'unsafe'})).toBe(false);expect(d.validateTool({name:'review_finish',arguments:{succeeded:true},rpcId:'false-finish'})).toBe(false);});const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(f.factories.lifecycle).toHaveBeenCalledOnce();expect(f.drivers).toHaveLength(1);const d=f.drivers[0],authority=f.messages[0].authority;
 expect(d.tools.map((t:any)=>t.name)).toEqual(['review_evidence','review_identity_lookup','review_snapshot','review_find_collaborators','review_collaborator']);expect(authority).toMatchObject({runId:f.begins[0].runId,role:'batch',workerId:id(1),generation:'f'.repeat(32),sourceHash,deadlineMs:wall+240000});expect(d.monotonicDeadline).toBe(241000);
 expect(d.validateTool({name:'review_evidence',arguments:{stream_id:id(2)},rpcId:'closed'})).toBe(false);expect(r.status().last).toMatchObject({outcome:'ended',complete:false});expect(f.life.recordCase).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({outcome:'pending'}));await r.close();
});
it('passes bare named arguments through the SAME interim dispatcher, and treats known busy as pending',async()=>{
 const f=fixture();f.setRunHook(async d=>{const input={name:'review_snapshot',arguments:{stream_id:id(2),raw_name:'Guest'},rpcId:'snapshot'};await d.callTool(input);expect(f.corrections.call).toHaveBeenCalledWith('review_snapshot',input.arguments);f.corrections.call.mockRejectedValueOnce(new ReviewDeferred('writer_busy; defer'));expect((await d.callTool({...input,rpcId:'busy'})).structuredContent.result).toMatchObject({status:'pending',reason:'writer_busy; defer'});});const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();await r.close();
});
it('reserves the fixed lifecycle operation allowance for final case accounting instead of overrunning native authority',async()=>{
 const f=fixture();let limit:any;
 f.setRunHook(async d=>{for(let n=0;n<33;n++)limit=await d.callTool({name:'review_evidence',arguments:{stream_id:id(2)},rpcId:'read_'+n});});
 const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();expect(f.life.evidence).toHaveBeenCalledTimes(31);expect(limit.structuredContent.result).toMatchObject({status:'pending',reason:'source_operation_limit; pending'});expect(r.status().last).toMatchObject({outcome:'ended'});expect(f.life.recordCase).toHaveBeenCalledOnce();await r.close();
});
it('source change, malformed lease or unknown claim cannot dispatch a provider or replace authority',async()=>{
 for(const fault of ['source','lease','unknown']){const f=fixture();if(fault==='source')f.profile.mockReturnValueOnce(f.profile()).mockImplementationOnce(()=>{throw Error('source changed');});else f.life.claim.mockImplementationOnce(async(o:any)=>fault==='unknown'?({status:'unknown'}as any):({status:'claimed',runId:o.runId,ownerId:o.ownerId,leaseUntil:NaN,records:[]}));const r=implementation.createClaudeReviewRuntime(f.options);await r.wake();await r.wake();expect(f.messages).toEqual([]);expect(f.begins).toHaveLength(1);expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'unknown'});await r.close();}
});
it('v0 has no daily inference path and retains original physical work in monitor state',async()=>{
 const f=fixture();f.life.status=()=>({pending:1,inhibited:false});const r=implementation.createClaudeReviewRuntime(f.options);await r.tick();expect(f.begins.map(o=>o.trigger)).toEqual(['hourly']);expect(r.status().pending).toBeGreaterThanOrEqual(1);expect(r.status().last?.complete).not.toBe(true);await r.close();
});
it('bounds shutdown while preserving a genuinely unresolved original transport and the interim lane',async()=>{
 const f=fixture();f.factories.messages.mockImplementationOnce((o:any)=>{f.messages.push(o);return {send:vi.fn(),attemptEvidence:()=>null,attemptExecution:()=>null,status:()=>({pending:1,inhibited:true}),whenIdle:()=>new Promise(()=>{})} as any;});
 const r=implementation.createClaudeReviewRuntime({...f.options,drainMs:20});await r.wake();
 expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.begins[0].runId,outcome:'unknown'});
 await expect(r.close()).rejects.toThrow(/drain/);expect(r.status().pending).toBeGreaterThanOrEqual(1);expect(f.corrections.close).not.toHaveBeenCalled();
},1000);
