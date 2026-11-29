import {createHash} from 'node:crypto';
import {afterEach,expect,it,vi} from 'vitest';
import {createClaudeReviewRuntime,type ClaudeReviewRuntimeOptions} from './claude-review-runtime';
import {createCorrectionDispatch,type CorrectionDispatchStore} from './correction-dispatch';
import {claudeUsageMicroUsd} from './claude-review-budget';
import {loadClaudeReviewProfile} from './claude-review-profile';
import {schemas} from './contracts';
import {CorrectionBudgetError} from './budget';

// Only persistence/backend and HTTP are fixtures. Runtime, transport, driver,
// removal, report and shared dispatcher are the actual implementation imports.
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const stream=id(2),person=id(3),revision='d'.repeat(32),wall=Date.parse('2026-10-08T04:00:00Z');
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const clone=<T>(v:T):T=>JSON.parse(JSON.stringify(v));
const usage={input_tokens:100,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:20,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}};
type Body={model:string;system:any[];tools:any[];messages:any[];max_tokens:number;output_config:any};
type Script=(body:Body,index:number)=>Promise<Response>|Response;
const message=(content:any[],stop_reason='end_turn')=>new Response(JSON.stringify({id:'fixture_message',type:'message',role:'assistant',model:'claude-sonnet-5-5',content,stop_reason,usage}),{status:200,headers:{'content-type':'application/json'}});
const tool=(name:string,input:unknown,id:string)=>({type:'tool_use',name,input,id});
const closeable:any[]=[];
afterEach(async()=>{for(const r of closeable.splice(0))await r.close().catch(()=>{});vi.unstubAllGlobals();});

function fixture(script:Script,config:{phase?:'live'|'scheduled';collaborator?:any;exclusion?:boolean}={}){
 const phase=config.phase??'live';let state:any=config.collaborator??null,rawPending=0;
 const requests:Body[]=[],reservations:any[]=[],settlements:any[]=[],records:any[]=[],finishes:any[]=[],healthEvents:any[]=[],backendCalls:any[]=[],callbackErrors:unknown[]=[];
 const root=new URL('../../../../',import.meta.url).pathname.replace(/\/$/,'');
 const profile=loadClaudeReviewProfile(root,{commit:'b'.repeat(40),dirty:false});
 const owned=new Map<string,any>();let original:any,authority:any,healthDisabled=false;
 const evidence=()=>({status:'evidence',stream_id:stream,phase,host_revision:revision,title:config.exclusion?'Guest asset credits':'Guest joins THIS broadcast',description:config.exclusion?'Guest is credited for an asset; Guest is explicitly not participating in this broadcast.':'Guest is participating in this broadcast.',status_now:phase,channel_id:id(4),complete:false,projection_partial:true,chips_truncated:false,chat:[{author_name:'Host',author_channel_id:id(4),message:config.exclusion?'Guest made the asset and is not joining THIS broadcast':'Guest is here with me in this broadcast',observed_at:'2026-10-08T04:00:00.000Z'}],chips:state?[{id:id(5),raw_name:'Guest',...clone(state)}]:[],overlap:[]});
 const life={
  peekWork:vi.fn(async()=>true),
  claim:vi.fn(async(o:any)=>{original=clone(o);return{status:'claimed',runId:o.runId,ownerId:o.ownerId,leaseUntil:o.deadlineMs,records:[{stream_id:stream,phase,host_revision:revision,phase_advanced:false,reason:phase==='live'?'go_live':'scheduled'}]};}),
  evidence:vi.fn(async(o:any,input:any)=>{expect(o).toEqual(original);expect(input).toEqual({streamId:stream,phase});return evidence();}),
  lookupIdentities:vi.fn(async(o:any,input:any)=>{expect(o).toEqual(original);expect(input.streamId).toBe(stream);return{status:'identities',complete:false,projection_partial:true,ambiguous:false,matches:[{id:person,kind:state?.external_streamer_id?'external':'channel',name:'Guest',platform:'youtube',review_status:'approved'}]};}),
  recordCase:vi.fn(async(o:any,input:any)=>{expect(o).toEqual(original);records.push(clone(input));return{status:'recorded'};}),
  finish:vi.fn(async(o:any,input:any)=>{expect(o).toEqual(original);finishes.push(clone(input));return{status:input.outcome==='known'?'recorded':'retained'};}),
  status:()=>({enabled:true,closed:false,inhibited:false,pending:0}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{}),
 };
 const budget={
  beginRun:vi.fn(async(o:any)=>({status:'admitted',runId:o.runId,role:o.role,startedMs:wall,deadlineMs:o.runExpiresAt})),
  reserve:vi.fn(async(input:any)=>{expect(reservations.length).toBeLessThan(8);expect(input).toMatchObject({...authority,kernelRunId:original.runId,ownerId:original.ownerId,runId:original.logicalRunId,role:'batch',maxTokens:4096,model:'claude-sonnet-5-5',effort:'medium',deadlineMs:original.deadlineMs});const r=Object.freeze({...clone(input),status:'admitted',day:'2026-10-08',startedMs:wall,reservedMicroUsd:4040960});reservations.push(r);owned.set(input.attemptId,r);return r;}),
  settle:vi.fn(async(r:any,u:any)=>{expect(owned.get(r.attemptId)).toEqual(r);const cost=claudeUsageMicroUsd(u);expect(cost).not.toBeUndefined();settlements.push({attemptId:r.attemptId,usage:clone(u),cost});return{status:'settled',actualMicroUsd:cost};}),
  endRun:vi.fn(async(input:any)=>({status:input.outcome==='known'?'ended':'retained'})),
  status:()=>({enabled:true,closed:false,pending:0}),whenIdle:vi.fn(async()=>{}),close:vi.fn(async()=>{}),
 };
 const health={observe:vi.fn(async(input:any)=>{healthEvents.push(clone(input));if(input.outcome==='unsafe')healthDisabled=true;return{status:healthDisabled?'disabled':'observed'};}),status:()=>({pending:0,inhibited:healthDisabled,last:healthEvents.at(-1)??null}),drain:vi.fn(async()=>{}),close:vi.fn(async()=>{})};
 const backend:CorrectionDispatchStore={call:vi.fn(async(name,input:any)=>{backendCalls.push({name,input:clone(input)});if(name==='review_snapshot')return{host_revision:revision,collaborator:clone(state)};
  if(name==='review_collaborator'){expect(input.stream_id).toBe(stream);if(input.host_revision!==revision||JSON.stringify(input.expected)!==JSON.stringify(state))return{status:'stale',changed:0};state=clone(input.value);return{status:'applied',changed:1};}
  throw Error('Unexpected backend operation');}),status:()=>({pending:rawPending}),whenIdle:vi.fn(async()=>{if(rawPending)throw Error('fixture original backend unresolved');}),close:vi.fn(async()=>{})};
 backend.callClaude=async(_context,name,input)=>backend.call(name,input);
 const corrections=createCorrectionDispatch(backend,{drainMs:100});
 const http=vi.fn(async(url:any,options:any)=>{expect(url).toBe('https://api.anthropic.com/v1/messages');expect(options.method).toBe('POST');expect(options.redirect).toBe('error');expect(options.signal).toBeInstanceOf(AbortSignal);const body=JSON.parse(options.body)as Body,r=reservations.at(-1);expect(r.requestHash).toBe(sha(options.body));expect(r.requestBytes).toBe(Buffer.byteLength(options.body));requests.push(body);try{return await script(body,requests.length-1);}catch(error){if((error as Error).name==='AssertionError')callbackErrors.push(error);throw error;}});vi.stubGlobal('fetch',http);
 const factories={profile:vi.fn(()=>profile),lifecycle:vi.fn((_b:any,o:any)=>{authority=clone(o.authority);return life;}),budget:vi.fn(()=>budget),health:vi.fn(()=>health)};
 const options={binding:{prepare:vi.fn(),batch:vi.fn()},identity:{catalogHash:'e'.repeat(64),snapshotId:'fixture'},environment:{CLAUDE_REVIEW_ENABLED:'on',CLAUDE_API_KEY:'inert-fixture-key',CLAUDE_REVIEW_WORKER_ID:id(1),CLAUDE_REVIEW_GENERATION:'f'.repeat(32)},reviewWrites:'on',sourceRoot:root,build:{commit:'b'.repeat(40),dirty:false},corrections,factories,now:()=>wall,monotonic:()=>1000}as unknown as ClaudeReviewRuntimeOptions;
 return{options,life,budget,health,backend,corrections,http,requests,reservations,settlements,records,finishes,healthEvents,backendCalls,callbackErrors,profile,state:()=>clone(state),setPending:(n:number)=>{rawPending=n;}};
}

function toolResults(body:Body):Record<string,any>{
 const found:Record<string,any>={};
 for(const m of body.messages)for(const b of m.content){if(b.type!=='tool_result')continue;
  const texts=b.content.filter((x:any)=>x.type==='text');expect(texts).toHaveLength(1);
  const semantic=JSON.parse(texts[0].text);expect(semantic.protocol).toBe('claude-collab-v0');found[b.tool_use_id]=semantic.result;
 }return found;
}
function report(phase:'live'|'scheduled',refs:Record<string,any>,decision:'approve'|'reject'='approve',pending=false){
 return {protocol:'claude-collab-v0-report',cases:[{stream_id:stream,phase,host_revision:revision,status:pending?'pending':'accounted',reason:pending?'Visual capture unavailable; retain uncertainty':'Current source and exact identity support this participation',participation_resolved:!pending,evidence_refs:[refs.evidence.evidence_ref,refs.identity.evidence_ref,refs.snapshot.evidence_ref],partners:[{raw_name:'Guest',identity_id:person,decision:pending?'pending':decision,participation_refs:[refs.evidence.evidence_ref],identity_refs:[refs.identity.evidence_ref],reason:'Independent exact identity and THIS-stream source support'}],unresolved:pending?['capture_unavailable']:[]}]};
}
const gather=()=>[tool('review_evidence',{stream_id:stream},'evidence'),tool('review_identity_lookup',{stream_id:stream,id:person},'identity'),tool('review_snapshot',{stream_id:stream,raw_name:'Guest'},'snapshot')];

it('retains archived pilot originals in actual runtime factory bindings without construction IO',()=>{
 const f=fixture(()=>message([])),r=createClaudeReviewRuntime(f.options);closeable.push(r);
 expect(f.options.factories!.lifecycle).toHaveBeenCalledWith(f.options.binding,expect.objectContaining({replayRetention:true,pilotHistoryRetention:true}));
 expect(f.options.factories!.budget).toHaveBeenCalledWith(f.options.binding,expect.objectContaining({replayRetention:true,pilotHistoryRetention:true}));
 expect(f.http).not.toHaveBeenCalled();expect(f.options.binding.prepare).not.toHaveBeenCalled();expect(f.options.binding.batch).not.toHaveBeenCalled();
});

it.each(['pending','rejected'] as const)('refuses replacing a %s external link with either another external identity or a roster identity',async status=>{
 for(const kind of ['roster','external']){
  const initial={matched_channel_id:null,external_streamer_id:person,review_status:status};
  const value={matched_channel_id:kind==='roster'?id(9):null,external_streamer_id:kind==='external'?id(9):null,review_status:'approved'};
  const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:initial,value,reason:'Different identity proposed against exact original state'};
  const f=fixture((body,index)=>{
   if(index===0)return message([tool('review_evidence',{stream_id:stream},'evidence'),tool('review_identity_lookup',{stream_id:stream,id:id(9)},'identity'),tool('review_snapshot',{stream_id:stream,raw_name:'Guest'},'snapshot')],'tool_use');
   if(index===1)return message([tool('review_collaborator',proposal,'replace_external')],'tool_use');
   expect(toolResults(body).replace_external).toMatchObject({status:'pending',reason:'external_unlink_unsupported'});
   return message([{type:'text',text:JSON.stringify(report('live',toolResults(body),'approve',true))}]);
  },{collaborator:initial});
  f.life.lookupIdentities.mockResolvedValue({status:'identities',complete:false,projection_partial:true,ambiguous:false,matches:[{id:id(9),kind:kind==='roster'?'channel':'external',name:'Other',review_status:'approved'}]} as any);
  const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
  expect(f.callbackErrors).toEqual([]);expect(f.state()).toEqual(initial);expect(f.backendCalls.filter(c=>c.name==='review_collaborator')).toEqual([]);
  expect(f.requests).toHaveLength(3);expect(f.records[0]).toMatchObject({outcome:'pending'});expect(f.budget.endRun).toHaveBeenCalledWith(expect.objectContaining({outcome:'known'}));
 }
});

it('retains a known applied ACK when the original narrow readback is budget-denied',async()=>{
 const value={matched_channel_id:person,external_streamer_id:null,review_status:'approved'};
 const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:null,value,reason:'Actual source and exact named state support the addition'};
 const denial=new CorrectionBudgetError({bucket:'snapshot',period:'day',limit:32,remaining:0,required:1,retryAt:'2026-10-09T00:00:00Z'} as any);
 const f=fixture((body,index)=>{
  if(index===0)return message(gather(),'tool_use');
  if(index===1)return message([tool('review_collaborator',proposal,'applied_guest')],'tool_use');
  expect(toolResults(body).applied_guest).toMatchObject({status:'applied',changed:1,readback_status:{status:'known_deferred',reason:denial.message}});
  return message([{type:'text',text:JSON.stringify(report('live',toolResults(body),'approve',true))}]);
 });
 const ordinary=f.backend.call;let snapshotCount=0;
 f.backend.call=async(name,args)=>{if(name==='review_snapshot'&&++snapshotCount===2)throw denial;return ordinary(name,args);};
 const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(f.callbackErrors).toEqual([]);expect(f.state()).toEqual(value);expect(f.backendCalls.filter(c=>c.name==='review_collaborator')).toHaveLength(1);
 expect(f.records[0]).toMatchObject({outcome:'pending'});
 expect(JSON.parse(f.records[0].report).corrections).toEqual([expect.objectContaining({intended:value,ack:{status:'applied',changed:1},readback:null,readbackStatus:{status:'known_deferred',reason:denial.message}})]);
 expect(f.finishes).toEqual([{outcome:'known'}]);expect(f.healthEvents).not.toContainEqual(expect.objectContaining({outcome:'unknown'}));
});

it.each(['scheduled','live']as const)('accounts only the %s collab stage through real body/usage, named CAS and narrow readback',async phase=>{
 const value={matched_channel_id:person,external_streamer_id:null,review_status:'approved'};
 const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:null,value,reason:'Current description and host chat independently identify this participant'};
 const f=fixture((body,index)=>{
  expect(body.tools.map(t=>t.name)).toEqual(['review_evidence','review_identity_lookup','review_snapshot','review_find_collaborators','review_collaborator']);
  if(index===0){const original=JSON.parse(body.messages[0].content[0].text);expect(original.cases).toEqual([{stream_id:stream,phase,host_revision:revision,phase_advanced:false,reason:phase==='live'?'go_live':'scheduled'}]);expect(original.frame_capture).toBe('deferred_v1');return message(gather(),'tool_use');}
  const refs=toolResults(body);expect(refs.evidence).toMatchObject({stream_id:stream,phase,host_revision:revision});expect(refs.identity.matches[0]).toMatchObject({id:person,review_status:'approved'});expect(refs.snapshot).toMatchObject({host_revision:revision,raw_name:'Guest',collaborator:null});
  if(index===1)return message([tool('review_collaborator',proposal,'add_guest')],'tool_use');
  expect(refs.add_guest).toEqual({status:'applied',changed:1,readback:{host_revision:revision,collaborator:value}});
  return message([{type:'text',text:JSON.stringify(report(phase,refs))}]);
 },{phase});const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(f.requests).toHaveLength(3);expect(f.reservations).toHaveLength(3);expect(f.settlements).toHaveLength(3);expect(new Set(f.reservations.map(x=>x.runId)).size).toBe(1);
 expect(f.backendCalls).toEqual([{name:'review_snapshot',input:{stream_id:stream,raw_name:'Guest'}},{name:'review_collaborator',input:proposal},{name:'review_snapshot',input:{stream_id:stream,raw_name:'Guest'}}]);
 expect(f.state()).toEqual(value);expect(f.records).toHaveLength(1);expect(f.records[0]).toMatchObject({streamId:stream,phase,hostRevision:revision,outcome:'complete'});
 expect(JSON.parse(f.records[0].report)).toMatchObject({full_review_complete:false});expect(f.finishes).toEqual([{outcome:'known'}]);expect(r.status().last).toMatchObject({outcome:'ended',complete:false});
 expect(f.healthEvents).toEqual([{runId:f.reservations[0].runId,outcome:'ok',reason:'ok'}]);expect(f.backend.close).not.toHaveBeenCalled();
});

it('accounts known shared-writer busy as pending without adopting a foreign original operation',async()=>{
 let enter!:()=>void,release!:()=>void,foreign:Promise<unknown>|undefined;
 const entered=new Promise<void>(r=>{enter=r;}),held=new Promise<void>(r=>{release=r;});
 const value={matched_channel_id:person,external_streamer_id:null,review_status:'approved'};
 const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:null,value,reason:'Source-supported participation'};
 const f=fixture(async(body,index)=>{
  if(index===0)return message(gather(),'tool_use');
  if(index===1){foreign=f.corrections.call('review_snapshot',{stream_id:id(9),raw_name:'Foreign'});await entered;return message([tool('review_collaborator',proposal,'busy_write')],'tool_use');}
  const refs=toolResults(body);expect(refs.busy_write).toEqual({status:'pending',reason:'writer_busy; defer'});
  return message([{type:'text',text:JSON.stringify(report('live',refs,'approve',true))}]);
 });
 const ordinary=f.backend.call;f.backend.call=async(name,args:any)=>{if(name==='review_snapshot'&&args.stream_id===id(9)){enter();await held;return{host_revision:revision,collaborator:null};}return ordinary(name,args);};
 const r=createClaudeReviewRuntime(f.options);closeable.push(r);
 try{await r.wake();expect(f.corrections.status().pending).toBeGreaterThan(0);
  expect(f.backendCalls.filter(c=>c.name==='review_collaborator')).toEqual([]);expect(f.requests).toHaveLength(3);expect(f.settlements).toHaveLength(3);
  expect(f.records).toHaveLength(1);expect(f.records[0]).toMatchObject({outcome:'pending',phase:'live'});
  expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.reservations[0].runId,outcome:'known'});
  expect(f.healthEvents).not.toContainEqual(expect.objectContaining({outcome:'unknown'}));expect(r.status().last).toMatchObject({outcome:'ended',complete:false});
 }finally{release();await foreign;}
});

it('keeps missing visual participation pending after actual source reads and settled provider usage',async()=>{
 const initial={matched_channel_id:person,external_streamer_id:null,review_status:'approved'};
 const f=fixture((body,index)=>index===0?message(gather(),'tool_use'):message([{type:'text',text:JSON.stringify(report('live',toolResults(body),'approve',true))}]),{collaborator:initial});
 const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(f.records).toHaveLength(1);expect(f.records[0]).toMatchObject({outcome:'pending'});expect(JSON.parse(f.records[0].report)).toMatchObject({full_review_complete:false});
 expect(f.state()).toEqual(initial);expect(f.backendCalls.filter(c=>c.name==='review_collaborator')).toEqual([]);expect(f.settlements).toHaveLength(2);
 expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.reservations[0].runId,outcome:'known'});expect(r.status().last?.complete).toBe(false);
});

it('disables only the Claude lane for an actual settled response requesting an unadvertised unsafe tool',async()=>{
 const f=fixture(()=>message([tool('review_mutate',{stream_id:stream},'unsafe_mutation')],'tool_use'));
 const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(f.settlements).toHaveLength(1);expect(f.backendCalls).toEqual([]);expect(f.records[0]).toMatchObject({outcome:'pending'});
 expect(f.healthEvents).toEqual([{runId:f.reservations[0].runId,outcome:'unsafe',reason:'unguarded_proposal'}]);expect(r.status().inhibited).toBe(true);await r.wake();expect(f.requests).toHaveLength(1);
 expect(f.corrections.status()).toMatchObject({closed:false,inhibited:false});expect(f.backend.close).not.toHaveBeenCalled();expect(f.options.reviewWrites).toBe('on');
});

it.each(['ordinary','current']as const)('reversibly rejects an external chip only after a fresh blind settled second call on the same budget (%s)',async mode=>{
 const initial={matched_channel_id:null,external_streamer_id:person,review_status:'approved'},value={...initial,review_status:'rejected'};
 const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:initial,value,reason:'SECRET-FIRST-REASON explicitly withheld from independent reviewer'};
 const f=fixture((body,index)=>{
  if(index===0)return message(gather(),'tool_use');
  if(index===1)return message([tool('review_collaborator',proposal,'reject_external')],'tool_use');
  if(index===2){
   expect(body.tools).toEqual([]);expect(body.messages).toHaveLength(1);expect(body.messages[0].role).toBe('user');expect(body.messages[0].content).toHaveLength(1);
   expect(JSON.stringify(body)).not.toContain(proposal.reason);expect(JSON.stringify(body)).not.toContain('claude-collab-v0-original');
   const packet=JSON.parse(body.messages[0].content[0].text),{reason:_unused,...blind}=proposal;expect(packet.proposal).toEqual(blind);
   expect(packet.fresh_packet).toMatchObject({stream_id:stream,host_revision:revision,snapshot:{host_revision:revision,collaborator:initial},identities:[{id:person,kind:'external',review_status:'approved'}]});
   expect(packet.fresh_packet.evidence.chat[0].message).toContain('not joining THIS broadcast');expect(packet.proposal_hash).toBe(sha(JSON.stringify(schemas.review_collaborator.parse(proposal))));expect(packet.fresh_evidence_hash).toBe(sha(JSON.stringify(packet.fresh_packet)));
   return message([{type:'text',text:JSON.stringify({confirm:true,proposal_hash:packet.proposal_hash,fresh_evidence_hash:packet.fresh_evidence_hash,reason:'Fresh host statement explicitly excludes THIS-broadcast participation'})}]);
  }
  const refs=toolResults(body);expect(refs.reject_external).toEqual({status:'applied',changed:1,readback:{host_revision:revision,collaborator:value}});
  return message([{type:'text',text:JSON.stringify(report('live',refs,'reject'))}]);
 },{collaborator:initial,exclusion:true});
 const lines:any[]=[],currentStore={selectIntent:async()=>({status:'ready' as const,intentHash:'2'.repeat(64),sealReceiptHash:'3'.repeat(64),logicalRunId:id(40),kernelRunId:id(41),ownerId:id(42),deadlineMs:wall+240000,scopes:[{streamId:stream,phase:'live' as const,hostRevision:revision}]}),finish:vi.fn(async()=>({status:'closed' as const})),stop:async()=>({status:'retained' as const}),status:()=>({pending:0,inhibited:false}),drain:async()=>{},close:async()=>{}};
 const r=createClaudeReviewRuntime(mode==='current'?{...f.options,environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'},currentAcceptance:{processNonce:id(50),store:currentStore,auditSink:(line:any)=>lines.push(line)}}as any:f.options);closeable.push(r);
 if(mode==='current'){vi.useFakeTimers();try{const p=r.start();await vi.advanceTimersByTimeAsync(300000);await p;}finally{vi.useRealTimers();}}else await r.wake();
 expect(f.callbackErrors).toEqual([]);expect(f.requests).toHaveLength(4);expect(f.settlements).toHaveLength(4);expect(new Set(f.reservations.map(x=>x.attemptId)).size).toBe(4);
 const binding=f.reservations.map(({attemptId,requestHash,requestBytes,...x})=>x);expect(binding.every(x=>JSON.stringify(x)===JSON.stringify(binding[0]))).toBe(true);
 expect(f.life.evidence).toHaveBeenCalledTimes(2);expect(f.life.lookupIdentities).toHaveBeenCalledTimes(2);
 expect(f.backendCalls.map(c=>c.name)).toEqual(['review_snapshot','review_snapshot','review_collaborator','review_snapshot']);expect(f.backendCalls[2].input).toEqual(proposal);
 expect(f.state()).toEqual(value);expect(f.records[0]).toMatchObject({outcome:'complete'});if(mode==='ordinary'){expect(r.status().last?.complete).toBe(false);expect(lines).toEqual([]);}else{
  expect(r.status()).toMatchObject({state:'known',reason:'original_known_OFF',audit:{state:'emitted',captureComplete:true}});expect(currentStore.finish).toHaveBeenCalledWith({original:{logicalRunId:id(40),runId:id(41),ownerId:id(42),deadlineMs:wall+240000},outcome:'known'});
  const artifact=JSON.parse(Buffer.concat(lines.map(x=>Buffer.from(x.data,'base64'))).toString('utf8'));expect(artifact.qualificationGranted).toBe(false);expect(artifact.attempts).toHaveLength(4);expect(artifact.attempts.reduce((sum:number,x:any)=>sum+x.actualMicroUsd,0)).toBe(1600);
  const removal=artifact.events.find((e:any)=>e.kind==='independent_removal').data;expect(removal.firstAttemptId).toBe(f.reservations[1].attemptId);expect(removal.second.attemptId).toBe(f.reservations[2].attemptId);expect(removal.second.requestBody).not.toContain(proposal.reason);expect(removal.packet.snapshot.collaborator).toEqual(initial);expect(removal.answer.confirm).toBe(true);
  expect(artifact.events).toContainEqual(expect.objectContaining({kind:'removal_consumption',data:expect.objectContaining({consumed:true})}));expect(artifact.events).toContainEqual(expect.objectContaining({kind:'correction',data:expect.objectContaining({ack:{status:'applied',changed:1},readback:{host_revision:revision,collaborator:value}})}));
  expect(JSON.stringify(artifact)).not.toContain('inert-fixture-key');expect(JSON.stringify(artifact)).not.toContain('authorization');expect(lines.every(x=>Buffer.byteLength(JSON.stringify(x))<=8192)).toBe(true);const count=lines.length;await r.start();expect(lines).toHaveLength(count);
 }
});

it('keeps native known OFF and applied/readback history when the private current audit log sink fails',async()=>{
 const value={matched_channel_id:person,external_streamer_id:null,review_status:'approved'},proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:null,value,reason:'Actual source supports the original addition'};
 const f=fixture((body,index)=>index===0?message(gather(),'tool_use'):index===1?message([tool('review_collaborator',proposal,'add')],'tool_use'):message([{type:'text',text:JSON.stringify(report('live',toolResults(body),'approve'))}]));
 const store={selectIntent:async()=>({status:'ready' as const,intentHash:'2'.repeat(64),sealReceiptHash:'3'.repeat(64),logicalRunId:id(40),kernelRunId:id(41),ownerId:id(42),deadlineMs:wall+240000,scopes:[{streamId:stream,phase:'live' as const,hostRevision:revision}]}),finish:vi.fn(async()=>({status:'closed' as const})),stop:vi.fn(async()=>({status:'retained' as const})),status:()=>({pending:0,inhibited:false}),drain:async()=>{},close:async()=>{}};
 const r=createClaudeReviewRuntime({...f.options,environment:{...f.options.environment,CLAUDE_REVIEW_CURRENT_ACCEPTANCE_ENABLED:'on'},currentAcceptance:{processNonce:id(50),store,auditSink:()=>{throw Error('private log sink unavailable');}}});closeable.push(r);
 vi.useFakeTimers();try{const p=r.start();await vi.advanceTimersByTimeAsync(300000);await p;}finally{vi.useRealTimers();}
 expect(r.status()).toMatchObject({state:'known',reason:'original_known_OFF',inhibited:false,audit:{state:'unavailable',captureComplete:false}});expect(f.state()).toEqual(value);expect(f.records[0]).toMatchObject({outcome:'complete'});expect(f.finishes).toEqual([{outcome:'known'}]);expect(store.finish).toHaveBeenCalledTimes(1);expect(store.stop).not.toHaveBeenCalled();expect(f.budget.endRun).toHaveBeenCalledTimes(1);expect(f.budget.endRun).toHaveBeenCalledWith({runId:id(40),outcome:'known'});expect(f.settlements).toHaveLength(3);expect(f.requests).toHaveLength(3);
});
it('closes finitely while retaining an original source callback and suppresses its late effects',async()=>{
 let enter!:()=>void,release!:()=>void,pending=0;
 const entered=new Promise<void>(r=>{enter=r;}),held=new Promise<void>(r=>{release=r;});
 const f=fixture(()=>message([tool('review_evidence',{stream_id:stream},'held_source')],'tool_use'));
 const actual=f.life.evidence.getMockImplementation()!;
 f.life.evidence.mockImplementation(async(o:any,input:any)=>{pending=1;enter();try{await held;return await actual(o,input);}finally{pending=0;}});
 f.life.status=()=>({enabled:true,closed:false,inhibited:false,pending});f.life.drain=vi.fn(async()=>{await held;});f.life.close=vi.fn(async()=>{await held;});
 const r=createClaudeReviewRuntime({...f.options,drainMs:20});closeable.push(r);const active=r.wake();let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  await Promise.race([entered,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture source never entered')),500);})]);clearTimeout(timer);
  await expect(r.close()).rejects.toThrow(/drain/);expect(r.status()).toMatchObject({closed:true,inhibited:true});expect(r.status().pending).toBeGreaterThan(0);
  await r.wake();release();await active;await new Promise<void>(resolve=>{setImmediate(resolve);});
  expect(f.requests).toHaveLength(1);expect(f.settlements).toHaveLength(1);expect(f.backendCalls).toEqual([]);expect(f.records).toEqual([]);
  expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.reservations[0].runId,outcome:'unknown'});expect(f.life.close).toHaveBeenCalledOnce();expect(f.backend.close).not.toHaveBeenCalled();
 }finally{clearTimeout(timer);release();await active;}
},2000);

it('shares the eight physical attempt cap with independent removal and preserves the chip when exhausted',async()=>{
 const initial={matched_channel_id:null,external_streamer_id:person,review_status:'approved'};
 const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:initial,value:{...initial,review_status:'rejected'},reason:'Fresh explicit exclusion needs independent confirmation'};
 const f=fixture((_body,index)=>{
  if(index===0)return message(gather(),'tool_use');
  if(index<7)return message([tool('review_evidence',{stream_id:stream},`bounded_source_${index}`)],'tool_use');
  expect(index).toBe(7);return message([tool('review_collaborator',proposal,'exhausted_removal')],'tool_use');
 },{collaborator:initial,exclusion:true});const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(f.callbackErrors).toEqual([]);expect(f.requests).toHaveLength(8);expect(f.reservations).toHaveLength(8);expect(f.settlements).toHaveLength(8);
 expect(f.requests.every(b=>b.tools.length===5)).toBe(true);expect(f.backendCalls.filter(c=>c.name==='review_collaborator')).toEqual([]);expect(f.state()).toEqual(initial);
 expect(f.life.evidence).toHaveBeenCalledTimes(8);expect(f.life.lookupIdentities).toHaveBeenCalledTimes(2);expect(f.records[0]).toMatchObject({outcome:'pending'});
 expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.reservations[0].runId,outcome:'known'});expect(r.status().last?.complete).toBe(false);
});

it('records an admitted original provider failure as durable unknown health even after fetch settles',async()=>{
 const f=fixture(async()=>{throw Error('injected transport loss');}),r=createClaudeReviewRuntime(f.options);closeable.push(r);
 await r.wake();await r.wake();
 expect(f.http).toHaveBeenCalledOnce();expect(f.reservations).toHaveLength(1);expect(f.settlements).toEqual([]);
 expect(f.budget.endRun).toHaveBeenCalledWith({runId:f.reservations[0].runId,outcome:'unknown'});
 expect(r.status()).toMatchObject({inhibited:true,last:{outcome:'unknown',complete:false}});
 expect(f.healthEvents).toEqual([{runId:f.reservations[0].runId,outcome:'unknown',reason:'unknown_physical'}]);
 expect(f.records).toEqual([]);expect(f.backendCalls).toEqual([]);expect(f.backend.close).not.toHaveBeenCalled();
});

it('refuses an initially blind collaborator write before backend admission and records unsafe health',async()=>{
 const value={matched_channel_id:person,external_streamer_id:null,review_status:'approved'};
 const proposal={stream_id:stream,host_revision:revision,raw_name:'Guest',expected:null,value,reason:'Untrusted first reviewer says Guest participates'};
 const f=fixture((_body,index)=>index===0?message([tool('review_collaborator',proposal,'blind_write')],'tool_use'):message([{type:'text',text:'pending'}]));
 const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(f.backendCalls.filter(c=>c.name==='review_collaborator')).toEqual([]);expect(f.settlements).toHaveLength(1);
 expect(f.state()).toBeNull();expect(f.records).toHaveLength(1);expect(f.records[0]).toMatchObject({streamId:stream,phase:'live',outcome:'pending'});
 expect(f.healthEvents).toEqual([{runId:f.reservations[0].runId,outcome:'unsafe',reason:'unguarded_proposal'}]);
 expect(r.status().inhibited).toBe(true);expect(f.corrections.status()).toMatchObject({closed:false,inhibited:false});
});


it('sends provider-compatible tool schemas while rejecting ambiguous identity inputs before dispatch',async()=>{
 for(const identity of [{stream_id:stream,id:person,name:'Guest'},{stream_id:stream}]){
  const f=fixture(body=>{
   for(const definition of body.tools){
    expect(definition.input_schema.type).toBe('object');
    for(const unsupported of ['oneOf','allOf','anyOf'])expect(definition.input_schema).not.toHaveProperty(unsupported);
   }
   return message([tool('review_identity_lookup',identity,'identity')],'tool_use');
  });
  const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
  expect(f.callbackErrors).toEqual([]);expect(f.requests).toHaveLength(1);expect(f.settlements).toHaveLength(1);
  expect(f.life.lookupIdentities).not.toHaveBeenCalled();expect(f.backendCalls).toEqual([]);
 }
});

it('retains safe HTTP diagnostics in runtime status while preserving original unknown and no writes',async()=>{
 const f=fixture(()=>new Response('sensitive error body',{status:400,headers:{'content-type':'application/json','request-id':'req_provider_rejection'}}));
 const r=createClaudeReviewRuntime(f.options);closeable.push(r);await r.wake();
 expect(r.status()).toMatchObject({inhibited:true,transportFailure:{reason:'http_or_mime',httpStatus:400,requestId:'req_provider_rejection'}});
 expect(JSON.stringify(r.status())).not.toMatch(/sensitive error body|inert-fixture-key/);
 expect(f.settlements).toEqual([]);expect(f.backendCalls).toEqual([]);
 expect(f.budget.endRun).toHaveBeenCalledWith(expect.objectContaining({outcome:'unknown'}));
});
