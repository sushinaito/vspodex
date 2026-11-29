import {describe,it,expect,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {claudeUsageMicroUsd} from './claude-review-budget';
import {CLAUDE_REVIEW_PROFILE_PIN} from './claude-review-profile';
import {claudeReplaySystem,createClaudeReplayRuntime} from './claude-review-replay-runtime';
import {parseClaudeReplayAnswer} from '@tsukimi/db/d1';

describe('fixed40 historical replay executor',()=>{
 it('starts a synchronously prepared local replay without deployment grace while still requiring the native seal',async()=>{
  vi.useFakeTimers();try{
   for(const sealed of [true,false]){
    const f=fixture();if(!sealed)f.store.selectIntent.mockResolvedValueOnce({status:'denied'} as never);
    const runtime=createClaudeReplayRuntime({...f.options,startupMode:'prepared-local'} as never),started=runtime.start();
    await vi.advanceTimersByTimeAsync(0);expect(f.store.selectIntent).toHaveBeenCalledOnce();await started;
    expect(runtime.status()).toMatchObject({state:sealed?'complete':'held',physicalCalls:sealed?40:0});await runtime.close();
   }
   expect(()=>createClaudeReplayRuntime({...fixture().options,startupMode:'arbitrary'} as never)).toThrow('Invalid Claude replay configuration');
  }finally{vi.useRealTimers();}
 });
 it('retains a bounded original provider failure in held replay status while preserving unknown accounting',async()=>{
  vi.useFakeTimers();try{
   const f=fixture();f.budget.settle.mockResolvedValueOnce({status:'unknown'} as never);
   f.fetchImpl.mockImplementationOnce(async()=>new Response(JSON.stringify(provider([{type:'text',text:'private response'}])),{headers:{'content-type':'application/json','request-id':'req_original_settlement'}}));
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   const status=runtime.status();expect(status).toMatchObject({state:'held',reason:'provider_accounting',physicalCalls:1,accountingComplete:false,providerFailure:{ordinal:0,reason:'usage_unknown',httpStatus:200,requestId:'req_original_settlement'}});
   expect(Object.isFrozen((status as any).providerFailure)).toBe(true);expect(JSON.stringify(status)).not.toContain('private response');
   await runtime.start();expect(f.fetchImpl).toHaveBeenCalledOnce();expect(f.store.record).not.toHaveBeenCalled();expect(f.budget.endRun).not.toHaveBeenCalled();await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('does not expose arbitrary provider stop text in monitor diagnostics',async()=>{
  vi.useFakeTimers();try{
   const f=fixture();f.fetchImpl.mockImplementationOnce(async()=>new Response(JSON.stringify({...provider([{type:'text',text:'private response'}]),stop_reason:'private-secret-value'}),{headers:{'content-type':'application/json'}}));
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({providerFailure:{reason:'unknown'}});expect(JSON.stringify(runtime.status())).not.toContain('private-secret-value');
   await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('accounts settled refusal and max_tokens before successful semantic proof without retry or known release',async()=>{
  vi.useFakeTimers();try{for(const stop of ['refusal','max_tokens']){const f=fixture();f.fetchImpl.mockImplementationOnce(async()=>new Response(JSON.stringify({...provider([{type:'text',text:'Paid incomplete answer'}]),stop_reason:stop}),{headers:{'content-type':'application/json'}}));const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;await runtime.start();expect(runtime.status()).toMatchObject({state:'held',physicalCalls:1,completed:0,actualMicroUsd:12,settledLedgerAttempts:1,accountingComplete:true});expect(f.fetchImpl).toHaveBeenCalledOnce();expect(f.store.record).not.toHaveBeenCalled();expect(f.store.finishCase).not.toHaveBeenCalled();expect(f.budget.endRun).not.toHaveBeenCalled();expect(f.store.advance).not.toHaveBeenCalled();await runtime.close();}}finally{vi.useRealTimers();}
 });
 it('distinguishes unresolved original usage from genuinely unexecuted zero accounting',async()=>{
  vi.useFakeTimers();try{for(const fault of ['usage_unknown','unexecuted']){const f=fixture();if(fault==='usage_unknown')f.budget.settle.mockResolvedValueOnce({status:'unknown'} as never);else f.store.admitCase.mockResolvedValueOnce({status:'denied'} as never);const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;expect(runtime.status()).toMatchObject({state:'held',actualMicroUsd:0,settledLedgerAttempts:0,accountingComplete:fault==='unexecuted',physicalCalls:fault==='unexecuted'?0:1});expect(f.store.record).not.toHaveBeenCalled();await runtime.close();}}finally{vi.useRealTimers();}
 });
 it('retains settled cost when original durable proof publication is unknown and keeps OFF status consistent',async()=>{
  const off=createClaudeReplayRuntime({enabled:false} as never);expect(off.status()).toMatchObject({actualMicroUsd:0,settledLedgerAttempts:0,accountingComplete:true});vi.useFakeTimers();try{const f=fixture();f.store.record.mockResolvedValueOnce({status:'unknown'} as never);const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;expect(runtime.status()).toMatchObject({state:'held',actualMicroUsd:12,settledLedgerAttempts:1,accountingComplete:true,completed:0});expect(f.store.advance).not.toHaveBeenCalled();await runtime.close();}finally{vi.useRealTimers();}
 });
 it('keeps OFF entirely inert and never loads sources or touches the ledger',async()=>{
  const selectIntent=vi.fn(),readProfile=vi.fn(),beginRun=vi.fn(),fetchImpl=vi.fn();
  const runtime=createClaudeReplayRuntime({enabled:false,store:{selectIntent} as never,budget:{beginRun} as never,readProfile,fetchImpl:fetchImpl as never} as never);
  await runtime.start();await runtime.close();
  expect(runtime.status()).toMatchObject({enabled:false,state:'off',pending:0,physicalCalls:0});
  expect(selectIntent).not.toHaveBeenCalled();expect(readProfile).not.toHaveBeenCalled();expect(beginRun).not.toHaveBeenCalled();expect(fetchImpl).not.toHaveBeenCalled();
 });
 it('waits one300s grace then permanently refuses a missing management seal without polling',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture(),selectIntent=f.store.selectIntent;selectIntent.mockResolvedValue({status:'denied'} as never);
   const runtime=createClaudeReplayRuntime(f.options as never);
   const started=runtime.start();
   await vi.advanceTimersByTimeAsync(299999);expect(selectIntent).not.toHaveBeenCalled();
   await vi.advanceTimersByTimeAsync(1);await started;expect(selectIntent).toHaveBeenCalledTimes(1);
   await runtime.start();await vi.advanceTimersByTimeAsync(600000);
   expect(selectIntent).toHaveBeenCalledTimes(1);expect(runtime.status()).toMatchObject({state:'held',physicalCalls:0});await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('runs the exact40 once with real Messages tools-disabled serialization and records before releasing each original',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture(),runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();
   await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({state:'complete',physicalCalls:40,completed:40});
   expect(f.fetchImpl).toHaveBeenCalledTimes(40);expect(f.store.selectIntent).toHaveBeenCalledTimes(1);expect(f.store.readSource).toHaveBeenCalledTimes(40);
   expect(f.events.slice(0,40)).toEqual(Array.from({length:40},(_,i)=>'source:'+i));
   for(let i=0;i<40;i++){
    expect(f.events.slice(40+i*7,47+i*7)).toEqual(['begin:'+i,'admit:'+i,'fetch:'+i,'record:'+i,'finish:'+i,'end:'+i,'advance:'+i]);
    const body=JSON.parse(String(f.fetchImpl.mock.calls[i]![1]!.body));
    expect(body.tools).toEqual([]);expect(body.messages).toEqual([{role:'user',content:[{type:'text',text:f.sources[i]}]}]);
    expect(body.model).toBe('claude-sonnet-5-5');expect(body.output_config).toMatchObject({effort:'medium',format:{type:'json_schema',schema:{type:'object',additionalProperties:false}}});expect(body.max_tokens).toBe(4096);
   }
   await runtime.start();expect(f.fetchImpl).toHaveBeenCalledTimes(40);await runtime.close();
  }finally{vi.useRealTimers();}
 });

 it('propagates the shorter native deadline through the original case, reservation and finish',async()=>{
  vi.useFakeTimers();try{
   const f=fixture();f.budget.beginRun.mockImplementation(async(o:{runId:string;runExpiresAt:number})=>{const ordinal=f.cases.findIndex(c=>c.logicalRunId===o.runId);f.events.push('begin:'+ordinal);return {status:'admitted',runId:o.runId,role:'batch',startedMs:Date.now()-1000,deadlineMs:o.runExpiresAt-1000};});
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({state:'complete',physicalCalls:40,completed:40});
   for(let i=0;i<40;i++){const ceiling=f.budget.beginRun.mock.calls[i]![0].runExpiresAt,original=f.store.admitCase.mock.calls[i]![0];expect(original.deadlineMs).toBe(ceiling-1000);expect(f.budget.reserve.mock.calls[i]![0].deadlineMs).toBe(original.deadlineMs);expect(f.store.finishCase.mock.calls[i]![0].deadlineMs).toBe(original.deadlineMs);}
   await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('refuses a native receipt beyond the original caller ceiling before case admission',async()=>{
  vi.useFakeTimers();try{const f=fixture();f.budget.beginRun.mockImplementation(async(o:{runId:string;runExpiresAt:number})=>({status:'admitted',runId:o.runId,role:'batch',startedMs:Date.now(),deadlineMs:o.runExpiresAt+1}));const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;expect(runtime.status()).toMatchObject({state:'held',physicalCalls:0});expect(f.store.admitCase).not.toHaveBeenCalled();await runtime.close();}finally{vi.useRealTimers();}
 });
 it('refuses a malformed process nonce or substituted profile authority before startup IO',()=>{
  const f=fixture();
  expect(()=>createClaudeReplayRuntime({...f.options,processNonce:'reused-environment-name'} as never)).toThrow('Invalid Claude replay configuration');
  expect(()=>createClaudeReplayRuntime({...f.options,authority:{...f.options.authority,sourceHash:'0'.repeat(64)}} as never)).toThrow('Invalid Claude replay configuration');
  expect(f.store.selectIntent).not.toHaveBeenCalled();expect(f.fetchImpl).not.toHaveBeenCalled();
 });
 it('refuses a backward original wall clock after budget admission without dispatching the model',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture();let wall=Date.now();f.options.now=()=>wall;
   f.budget.beginRun.mockImplementation(async(o:{runId:string;runExpiresAt:number})=>{wall--;return {status:'admitted',runId:o.runId,role:'batch',startedMs:wall,deadlineMs:o.runExpiresAt};});
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();wall+=300000;
   await vi.advanceTimersByTimeAsync(300000);await started;
   expect(f.fetchImpl).not.toHaveBeenCalled();expect(runtime.status()).toMatchObject({state:'held',physicalCalls:0});await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('validates the full40 source projections before any paid call even when an unsupported label has a matching hash',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture();f.sources[39]=JSON.stringify({...JSON.parse(f.sources[39]!),reference_verdict:'synthetic-forbidden-label'});f.cases[39]!.sourceReceiptHash=sha(f.sources[39]!);
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(f.fetchImpl).not.toHaveBeenCalled();expect(f.budget.beginRun).not.toHaveBeenCalled();expect(runtime.status()).toMatchObject({state:'held',physicalCalls:0});await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('retains a paid malformed semantic answer as known abstention and advances without a second request',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture();f.fetchImpl.mockImplementationOnce(async()=>new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content:[{type:'text',text:'{malformed original answer'}],stop_reason:'end_turn',usage:{input_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:1,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}}}),{status:200,headers:{'content-type':'application/json'}}));
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({state:'complete',physicalCalls:40,completed:40});expect(f.fetchImpl).toHaveBeenCalledTimes(40);
   const originalProof=JSON.parse(f.store.record.mock.calls[0]![1]);expect(originalProof.response.content).toEqual([{type:'text',text:'{malformed original answer'}]);
   expect(f.store.finishCase.mock.calls[0]![1]).toEqual({outcome:'known'});expect(f.store.advance).toHaveBeenCalledTimes(40);await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('retains a known native admission denial after budget admission with no model dispatch',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture();f.store.admitCase.mockResolvedValue({status:'denied'} as never);
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({state:'held',reason:'known_native_admission_denied',physicalCalls:0});expect(f.fetchImpl).not.toHaveBeenCalled();expect(f.budget.endRun).not.toHaveBeenCalled();expect(f.store.stop).toHaveBeenCalledWith('known_native_admission_denied');await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('retains all40 known paid abstentions without turning delivery completion into agreement',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture();f.fetchImpl.mockImplementation(async()=>new Response(JSON.stringify(provider([{type:'text',text:'{invalid original answer'}])),{status:200,headers:{'content-type':'application/json'}}));
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({state:'complete',physicalCalls:40,completed:40});expect(f.store.record).toHaveBeenCalledTimes(40);
   const decided=f.store.record.mock.calls.filter(([original,json])=>parseClaudeReplayAnswer(JSON.parse(json).response.content,f.sources[Number(original.ordinal)]!).status==='parsed').length;
   expect(decided).toBe(0);expect(decided>=30).toBe(false);expect(f.store.advance).toHaveBeenCalledTimes(40);await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('stops on an original tool-use response or unknown durable proof without replay or authority release',async()=>{
  vi.useFakeTimers();
  try{
   for(const fault of ['unsafe','record_unknown']){
    const f=fixture();if(fault==='unsafe')f.fetchImpl.mockImplementationOnce(async()=>new Response(JSON.stringify({...provider([{type:'tool_use',id:'bad_tool',name:'review_collaborator',input:{}}]),stop_reason:'tool_use'}),{status:200,headers:{'content-type':'application/json'}}));else f.store.record.mockResolvedValueOnce({status:'unknown'} as never);
    const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;await runtime.start();
    expect(runtime.status()).toMatchObject({state:'held',physicalCalls:1,completed:0});expect(f.store.record).toHaveBeenCalledOnce();expect(f.store.finishCase).not.toHaveBeenCalled();expect(f.budget.endRun).not.toHaveBeenCalled();expect(f.store.advance).not.toHaveBeenCalled();expect(f.fetchImpl).toHaveBeenCalledOnce();await runtime.close();
   }
  }finally{vi.useRealTimers();}
 });
 it('never exposes an arbitrary dependency error through the safe monitor or native stop reason',async()=>{
  vi.useFakeTimers();
  try{
   const f=fixture();f.store.readSource.mockRejectedValueOnce(Error('synthetic_private_value'));
   const runtime=createClaudeReplayRuntime(f.options as never),started=runtime.start();await vi.advanceTimersByTimeAsync(300000);await started;
   expect(runtime.status()).toMatchObject({state:'held',reason:'replay_unknown',physicalCalls:0});expect(f.store.stop).toHaveBeenCalledWith('replay_unknown');expect(JSON.stringify(runtime.status())).not.toContain('synthetic_private_value');await runtime.close();
  }finally{vi.useRealTimers();}
 });
 it('reports the public request timeout promptly while retaining its actual fetch until original settlement',async()=>{
  vi.useFakeTimers();let release!:(response:Response)=>void;let runtime:ReturnType<typeof createClaudeReplayRuntime>|undefined,started:Promise<void>|undefined,closeError:Promise<unknown>|undefined;
  try{
   const f=fixture();f.fetchImpl.mockImplementationOnce(()=>new Promise<Response>(resolve=>{release=resolve;}));runtime=createClaudeReplayRuntime(f.options as never);let returned=false;started=runtime.start().then(()=>{returned=true;});
   await vi.advanceTimersByTimeAsync(335001);
   expect(returned).toBe(true);expect(runtime.status()).toMatchObject({state:'held',physicalCalls:1,completed:0});expect(runtime.status().pending).toBeGreaterThan(0);
   expect(f.store.record).not.toHaveBeenCalled();expect(f.store.advance).not.toHaveBeenCalled();expect(f.budget.endRun).not.toHaveBeenCalled();
   closeError=runtime.close().then(()=>null,error=>error);await vi.advanceTimersByTimeAsync(55001);expect(await closeError).toMatchObject({message:'claude_replay_drain_unknown'});expect(runtime.status().pending).toBeGreaterThan(0);
  }finally{
   release?.(new Response(JSON.stringify(provider([{type:'text',text:'late unqualified response'}])),{status:200,headers:{'content-type':'application/json'}}));await started;if(closeError)await closeError;else await runtime?.close();vi.useRealTimers();
  }
 });
});

const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const id=(n:number)=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
const provider=(content:unknown[])=>({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content,stop_reason:'end_turn',usage:{input_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:1,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}}});
function fixture(){
 const boot=Date.now(),events:string[]=[],sources=Array.from({length:40},(_,i)=>JSON.stringify({kind:'retained-d1-replay-source-v1',stream_id:id(i+1),channel_id:id(100+i),host_name:'Fixture host',platform:'youtube',platform_video_id:'fixture-video',retained_status:'ended',original_phase_verified:false,source_start_at:'2026-10-01T00:00:00Z',updated_at:'2026-10-01T01:00:00Z',title:'Fixture duo',description:'Fixture retained text',description_truncated:false,chat:[],overlap:[],candidates:[],limitations:['retained_replay_not_original_phase','no_retained_frames']}));
 const cases=sources.map((s,i)=>({ordinal:i,caseId:id(i+1),sourceReceiptHash:sha(s),goldReceiptHash:'e'.repeat(64),logicalRunId:id(1000+i),kernelRunId:id(2000+i),ownerId:id(3000+i),attemptId:id(4000+i)}));
 const system='Synthetic shipped eight-document profile',profile={commit:'a'.repeat(40),manifestSha256:CLAUDE_REVIEW_PROFILE_PIN,sourceHash:sha(system),system,fileHashes:{'SCHEMA.json':'b'.repeat(64)}};
 let current=-1;
 const store={selectIntent:vi.fn(async()=>({status:'ready',deadlineMs:boot+7200000,cases})),readSource:vi.fn(async(i:number)=>{events.push('source:'+i);return {status:'source',sourceJSON:sources[i]};}),admitCase:vi.fn(async(o:Record<string,unknown>)=>{current=Number(o.ordinal);events.push('admit:'+current);return {status:'admitted',...cases[current],...o};}),record:vi.fn(async(o:Record<string,unknown>,json:string)=>{events.push('record:'+o.ordinal);const proof=JSON.parse(json);expect(proof.attemptId).toBe(o.attemptId);expect(sha(proof.requestBody)).toBe(proof.reservation.requestHash);return {status:'recorded',recordHash:sha(json)};}),finishCase:vi.fn(async(o:Record<string,unknown>,_outcome:{outcome:'known'|'unknown'})=>{events.push('finish:'+o.ordinal);return {status:'finished'};}),advance:vi.fn(async(o:Record<string,unknown>)=>{events.push('advance:'+o.ordinal);return {status:'advanced'};}),stop:vi.fn(async()=>({status:'retained'})),status:()=>({pending:0,inhibited:false}),whenIdle:async()=>{},close:async()=>{}};
 const budget={beginRun:vi.fn(async(o:{runId:string;runExpiresAt:number})=>{current=cases.findIndex(c=>c.logicalRunId===o.runId);events.push('begin:'+current);return {status:'admitted',runId:o.runId,role:'batch',startedMs:Date.now(),deadlineMs:o.runExpiresAt};}),reserve:vi.fn(async(o:Record<string,unknown>)=>({status:'admitted',...o,day:'2026-10-08',startedMs:Date.now(),reservedMicroUsd:4040960})),settle:vi.fn(async(_r:unknown,u:unknown)=>({status:'settled',actualMicroUsd:claudeUsageMicroUsd(u)})),endRun:vi.fn(async()=>{events.push('end:'+current);return {status:'ended'};}),status:()=>({enabled:true,closed:false,pending:0}),whenIdle:async()=>{},close:async()=>{}};
 const fetchImpl=vi.fn(async(_url:unknown,_init?:RequestInit)=>{events.push('fetch:'+current);return new Response(JSON.stringify({id:'msg_fixture',type:'message',role:'assistant',model:'claude-sonnet-5-5',content:[{type:'text',text:JSON.stringify({stream_id:cases[current]!.caseId,status:'decided',participation_complete:true,candidate_decisions:[],participants:[],excluded_mentions:[],unresolved:[]})}],stop_reason:'end_turn',usage:{input_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:1,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}}}),{status:200,headers:{'content-type':'application/json'}});});
 return {store,budget,fetchImpl,events,sources,cases,options:{enabled:true,processNonce:id(9000),profile,readProfile:()=>profile,authority:{workerId:id(9001),generation:'c'.repeat(32),sourceHash:sha(claudeReplaySystem(system))},cohortHash:sha(JSON.stringify(cases.map(c=>c.caseId))),manifestHash:'f'.repeat(64),store,budget,apiKey:'synthetic-key-not-a-credential',fetchImpl,now:()=>Date.now(),mono:()=>Date.now()}};
}
