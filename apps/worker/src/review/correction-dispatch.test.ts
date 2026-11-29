import {expect,it,vi} from 'vitest';
import {ReviewDeferred} from './errors';
import {CorrectionBudgetError} from './budget';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'correction-dispatch').catch(()=>({}));
const args={stream_id:'00000000-0000-4000-8000-000000000001',host_revision:'a'.repeat(32),raw_name:'Guest',expected:null,value:{matched_channel_id:'00000000-0000-4000-8000-000000000002',external_streamer_id:null,review_status:'approved'},reason:'Verified original evidence'};
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const deferred=()=>{let resolve!:(value:any)=>void,reject!:(error:unknown)=>void;const promise=new Promise<any>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const make=(call=vi.fn(async()=>({status:'applied',changed:1})),extra={})=>{const store={call,close:vi.fn(async()=>{}),...extra};return {store,dispatch:implementation.createCorrectionDispatch(store)};};
it('constructs without I/O and rejects malformed or expanded contracts before admission',async()=>{
 const {store,dispatch}=make();expect(store.call).not.toHaveBeenCalled();for(const input of[{}, {...args,host_revision:'bad'},{...args,sql:'delete from stream'}])await expect(dispatch.call('review_collaborator',input)).rejects.toThrow();
 expect(store.call).not.toHaveBeenCalled();expect(dispatch.status()).toMatchObject({busy:false,inhibited:false,pending:0,closed:false});await dispatch.close();expect(store.close).toHaveBeenCalledTimes(1);
});
it('shares one actual operation, rejects overlap before admission, and never queues the stale decision',async()=>{
 const held=deferred(),{store,dispatch}=make(vi.fn(()=>held.promise));const first=dispatch.call('review_collaborator',args);await Promise.resolve();await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_busy; defer');expect(store.call).toHaveBeenCalledTimes(1);expect(dispatch.status()).toMatchObject({busy:true,pending:1});
 held.resolve({status:'applied',changed:1});expect(await first).toEqual({status:'applied',changed:1});await dispatch.whenIdle();expect(store.call).toHaveBeenCalledTimes(1);await dispatch.close();
});
it('caller timeout does not release the original promise or falsely complete drain',async()=>{
 const held=deferred(),{dispatch}=make(vi.fn(()=>held.promise));const first=dispatch.call('review_collaborator',args);await Promise.resolve();expect(await Promise.race([first,new Promise(resolve=>setTimeout(()=>resolve('public timeout'),5))])).toBe('public timeout');
 let drained=false;const idle=dispatch.whenIdle().then(()=>drained=true);await new Promise(resolve=>setTimeout(resolve,5));expect(drained).toBe(false);expect(dispatch.status().pending).toBe(1);held.resolve({status:'stale',changed:0});await first;await idle;expect(drained).toBe(true);await dispatch.close();
});
it('unknown tool rejection inhibits writes and drain remains unknown even after the public promise settled',async()=>{
 const call=vi.fn().mockRejectedValueOnce(Error('Database operation exceeded3000ms')).mockResolvedValue({host_revision:'a'.repeat(32)}),{store,dispatch}=make(call);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow();expect(dispatch.status()).toMatchObject({inhibited:true,pending:0});await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(store.call).toHaveBeenCalledTimes(1);
 // Round 4 of the #1485 review: a read spends a durable admission debit, so it waits for recovery too.
 await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unknown; verify current state');expect(store.call).toHaveBeenCalledTimes(1);await expect(dispatch.whenIdle()).rejects.toThrow('correction_dispatch_unknown');await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');expect(store.close).not.toHaveBeenCalled();
});
it('known budget and explicit pre-dispatch deferrals release the lane without weakening later CAS',async()=>{
 const call=vi.fn().mockRejectedValueOnce(new CorrectionBudgetError({admitted:false,bucket:'corrections',period:'hour',limit:32,remaining:0,required:1,retryAt:'2099-01-01T00:00:00Z'})).mockRejectedValueOnce(new ReviewDeferred('writer_unavailable')).mockResolvedValue({status:'stale',changed:0}),{dispatch}=make(call);
 await expect(dispatch.call('review_collaborator',args)).rejects.toBeInstanceOf(CorrectionBudgetError);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unavailable');expect(dispatch.status().inhibited).toBe(false);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'stale',changed:0});await dispatch.close();
});
it('a malformed write ACK inhibits instead of granting a successful or retryable outcome',async()=>{
 for(const result of[{status:'pending',changed:0},{status:'applied',changed:0},{status:'stale',changed:1},{status:'applied',changed:1,complete:true}]){const {dispatch}=make(vi.fn(async()=>result));await expect(dispatch.call('review_collaborator',args)).rejects.toThrow();expect(dispatch.status().inhibited).toBe(true);await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');}
});
it('optional trusted raw-work drain remains inside shared occupancy',async()=>{
 const held=deferred(),{dispatch}=make(undefined,{whenIdle:()=>held.promise});const first=dispatch.call('review_collaborator',args);await Promise.resolve();await Promise.resolve();await expect(dispatch.call('review_capabilities',{})).rejects.toThrow('writer_busy; defer');held.resolve(undefined);await first;await dispatch.close();
});
it('close refuses new calls, waits for the original operation and closes the selected store once',async()=>{
 const held=deferred(),{store,dispatch}=make(vi.fn(()=>held.promise));const first=dispatch.call('review_collaborator',args);let done=false;const close=dispatch.close().then(()=>done=true);await Promise.resolve();expect(done).toBe(false);await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unavailable');held.resolve({status:'applied',changed:1});await first;await close;await dispatch.close();expect(store.close).toHaveBeenCalledTimes(1);
});
it('failed bounded drain never closes resources underneath the still-owned physical operation',async()=>{
 const held=deferred(),store={call:vi.fn(()=>held.promise),close:vi.fn(async()=>{})},dispatch=implementation.createCorrectionDispatch(store,{drainMs:10}),first=dispatch.call('review_collaborator',args);
 await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');expect(store.close).not.toHaveBeenCalled();expect(dispatch.status()).toMatchObject({closed:true,inhibited:true,pending:1});held.resolve({status:'applied',changed:1});await first;await expect(dispatch.whenIdle()).rejects.toThrow('correction_dispatch_unknown');
});
it('a timed-out optional raw drain keeps its original promise occupied and never reopens the lane',async()=>{
 const held=deferred(),store={call:vi.fn(async()=>({status:'applied',changed:1})),whenIdle:()=>held.promise,close:vi.fn(async()=>{})},dispatch=implementation.createCorrectionDispatch(store,{drainMs:10});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(dispatch.status()).toMatchObject({busy:true,inhibited:true,pending:1});await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_busy; defer');await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');expect(store.close).not.toHaveBeenCalled();held.resolve(undefined);await Promise.resolve();await Promise.resolve();expect(dispatch.status().pending).toBe(0);await expect(dispatch.whenIdle()).rejects.toThrow('correction_dispatch_unknown');
});
it('trusted raw pending remains busy before all admissions after its bounded drain has rejected',async()=>{
 let rawPending=0;const store={call:vi.fn().mockImplementationOnce(async()=>{rawPending=1;throw Error('Database operation exceeded3000ms');}).mockResolvedValue({host_revision:'a'.repeat(32)}),whenIdle:vi.fn().mockRejectedValueOnce(Error('raw drain exceeded')).mockResolvedValue(undefined),status:()=>({pending:rawPending}),close:vi.fn(async()=>{})},dispatch=implementation.createCorrectionDispatch(store,{drainMs:10});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(dispatch.status()).toMatchObject({busy:true,inhibited:true,pending:1});
 for(const name of['review_capabilities','review_snapshot','review_collaborator'])await expect(dispatch.call(name,name==='review_snapshot'?{stream_id:args.stream_id}:name==='review_capabilities'?{}:args)).rejects.toThrow('writer_busy; defer');expect(store.call).toHaveBeenCalledTimes(1);
 rawPending=0;await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unknown; verify current state');await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');expect(store.close).not.toHaveBeenCalled();expect(store.call).toHaveBeenCalledTimes(1);
});
it('malformed trusted native status fails closed before any read or write admission',async()=>{
 for(const status of[()=>({pending:-1}),()=>({pending:NaN}),()=>({pending:1.5}),()=>({pending:'0'}),()=>{throw Error('unknown status');}]){const store={call:vi.fn(async()=>({host_revision:'a'.repeat(32)})),whenIdle:vi.fn(async()=>{}),status,close:vi.fn(async()=>{})},dispatch=implementation.createCorrectionDispatch(store);await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unknown; verify current state');expect(store.call).not.toHaveBeenCalled();expect(dispatch.status().inhibited).toBe(true);await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');expect(store.close).not.toHaveBeenCalled();}
 const store={call:vi.fn(async()=>({})),close:vi.fn(async()=>{})};expect(()=>implementation.createCorrectionDispatch({...store,status:()=>({pending:0})})).toThrow('Invalid correction dispatcher');expect(()=>implementation.createCorrectionDispatch({...store,whenIdle:async()=>{},status:0})).toThrow('Invalid correction dispatcher');
});
const claudeTuple=()=>({logicalRunId:'00000000-0000-4000-8000-000000000010',runId:'00000000-0000-4000-8000-000000000011',ownerId:'00000000-0000-4000-8000-000000000012',workerId:'00000000-0000-4000-8000-000000000013',generation:'b'.repeat(32),sourceHash:'c'.repeat(64),snapshotId:'fixture-snapshot',catalogHash:'d'.repeat(64),streamId:args.stream_id,phase:'live',hostRevision:args.host_revision,deadlineMs:2000,monotonicDeadline:1000});
it('private Claude dispatch preserves original clocks across the queued callback and does not fall back to bare calls',async()=>{
 let wall=1000,mono=0;const store={call:vi.fn(async()=>({status:'applied',changed:1})),callClaude:vi.fn(async()=>({status:'applied',changed:1})),close:vi.fn(async()=>{})},dispatch=implementation.createCorrectionDispatch(store);
 expect(typeof implementation.createClaudeCorrectionContext).toBe('function');const context=implementation.createClaudeCorrectionContext(claudeTuple(),{now:()=>wall,monotonic:()=>mono});
 const late=dispatch.callClaude(context,'review_collaborator',args);mono=1000;await expect(late).rejects.toThrow('original_claude_authority_unavailable');expect(store.call).not.toHaveBeenCalled();expect(store.callClaude).not.toHaveBeenCalled();expect(dispatch.status().inhibited).toBe(false);
 wall=1001;mono=1;const valid=implementation.createClaudeCorrectionContext(claudeTuple(),{now:()=>wall,monotonic:()=>mono});expect(await dispatch.callClaude(valid,'review_collaborator',args)).toEqual({status:'applied',changed:1});expect(store.callClaude).toHaveBeenCalledTimes(1);expect(store.call).not.toHaveBeenCalled();
 await expect(dispatch.callClaude({},'review_collaborator',args)).rejects.toThrow('original_claude_authority_unavailable');await expect(dispatch.callClaude(valid,'review_collaborator',{...args,stream_id:'00000000-0000-4000-8000-000000000099'})).rejects.toThrow('original_claude_authority_unavailable');await dispatch.close();
});
it('a missing private Claude token cannot silently select the interim bare dispatch path',async()=>{
 const {store,dispatch}=make();await expect(dispatch.callClaude(undefined,'review_collaborator',args)).rejects.toThrow('original_claude_authority_unavailable');expect(store.call).not.toHaveBeenCalled();await dispatch.close();
});

// Self-healing latch (Oct 11): a single unknown outcome used to block every
// later write until a process restart, silently. An unknown outcome latches
// with a fixed reason and refuses writes for a quiet period, measured on a
// monotonic clock, that is longer than the corrections binding's D1 deadline
// fence (after which no abandoned batch can commit); writes then reopen only
// after the composition verifies that no corrections command is in flight.
// Reads latch too when their outcome is unknown: they spend durable accounting
// writes (admission budget, provider ledger).
const remoteUnknown=()=>Error('D1 remote operation failed; outcome may have committed; do not automatically retry');
const WALL=1_791_700_000_000;
const healing=(call:any,verify:any,extra:Record<string,unknown>={},options:Record<string,unknown>={},policy:Record<string,unknown>={})=>{let clock=0,wall=WALL;const events:any[]=[];const store={call,close:vi.fn(async()=>{}),...extra};
 const dispatch=implementation.createCorrectionDispatch(store,{drainMs:50,...options,recovery:{quietMs:1000,verify,now:()=>clock,wall:()=>wall,onEvent:(e:any)=>events.push(e),...policy}});
 return {store,dispatch,events,tick:(ms:number)=>{clock+=ms;wall+=ms;},jumpWall:(ms:number)=>{wall+=ms;},setClock:(v:number)=>{clock=v;}};};
it('a read that settled with a malformed answer or a known refusal defers without latching',async()=>{
 const call=vi.fn().mockResolvedValueOnce({error:'boom'}).mockRejectedValueOnce(new ReviewDeferred('operation_unavailable')).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true),{dispatch,events}=healing(call,verify);
 await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('read_unavailable; defer');
 await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('operation_unavailable');
 expect(dispatch.status()).toMatchObject({inhibited:false,latch:null});expect(events).toEqual([]);
 expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).not.toHaveBeenCalled();await dispatch.close();
});
it('a read whose outcome is unknown latches writes like a write does, and recovers the same way',async()=>{
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true),{dispatch,events,tick}=healing(call,verify);
 await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unknown; verify current state');
 expect(dispatch.status()).toMatchObject({inhibited:true,latch:{reason:'remote_unknown',tool:'review_snapshot',sinceMs:WALL}});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');
 await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unknown; verify current state'); // reads wait for recovery too
 tick(1000);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).toHaveBeenCalledTimes(1);expect(events.map(e=>e.type)).toEqual(['latched','recovered']);expect(call).toHaveBeenCalledTimes(2);
});
it('an unknown write latches once with a fixed reason code and no payload',async()=>{
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()),verify=vi.fn(async()=>true),{store,dispatch,events}=healing(call,verify);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');
 expect(dispatch.status()).toMatchObject({inhibited:true,latch:{reason:'remote_unknown',tool:'review_collaborator',sinceMs:WALL}});
 expect(events).toEqual([{type:'latched',reason:'remote_unknown',tool:'review_collaborator',sinceMs:WALL}]);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(events).toHaveLength(1);expect(store.call).toHaveBeenCalledTimes(1);expect(verify).not.toHaveBeenCalled();
});
it('writes reopen only after the quiet period and a passing in-flight check',async()=>{
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true),{store,dispatch,events,tick}=healing(call,verify);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 tick(999);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(verify).not.toHaveBeenCalled();
 tick(1);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).toHaveBeenCalledTimes(1);expect(store.call).toHaveBeenCalledTimes(2);
 expect(dispatch.status()).toMatchObject({inhibited:false,latch:null});expect(events.map(e=>e.type)).toEqual(['latched','recovered']);
 await dispatch.whenIdle();await dispatch.close();expect(store.close).toHaveBeenCalledTimes(1);
});
it('a failed, throwing or slow in-flight check keeps the latch and restarts the quiet period',async()=>{
 const never=new Promise<boolean>(()=>{}),verify=vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(Error('check failed')).mockReturnValueOnce(never).mockResolvedValue(true);
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),{store,dispatch,events,tick}=healing(call,verify);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 for(let i=0;i<3;i++){tick(1000);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(verify).toHaveBeenCalledTimes(i+1);
  tick(999);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow(/writer_unknown|writer_busy/);expect(verify).toHaveBeenCalledTimes(i+1);tick(-999);}
 expect(store.call).toHaveBeenCalledTimes(1);expect(events.filter(e=>e.type==='recovery_failed')).toHaveLength(3);expect(dispatch.status().inhibited).toBe(true);
});
it('no recovery check runs while raw D1 work is still in flight',async()=>{
 let raw=0;const call=vi.fn().mockImplementationOnce(async()=>{throw remoteUnknown();}).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true);
 const {dispatch,tick}=healing(call,verify,{whenIdle:async()=>{},status:()=>({pending:raw})});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');raw=1;tick(5000);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_busy; defer');expect(verify).not.toHaveBeenCalled();
 raw=0;expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).toHaveBeenCalledTimes(1);
});
it('capabilities report ready:false with the latch while writes are refused',async()=>{
 const caps={role:'grok_bot_corrections',storage:'d1',ready:true};const call=vi.fn().mockResolvedValueOnce(caps).mockRejectedValueOnce(remoteUnknown()).mockResolvedValue(caps),verify=vi.fn(async()=>true),{dispatch,tick}=healing(call,verify);
 expect(await dispatch.call('review_capabilities',{})).toEqual(caps);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');tick(250);
 expect(await dispatch.call('review_capabilities',{})).toEqual({...caps,ready:false,writer_latched:{reason:'remote_unknown',since_s_ago:0,recheck_in_s:1}});
 // Answered locally from the last answer: no admission debit while latched.
 expect(call).toHaveBeenCalledTimes(2);
});
it('rejects an invalid recovery policy at construction',async()=>{
 const store={call:vi.fn(),close:vi.fn(async()=>{})};
 for(const recovery of[{quietMs:0,verify:async()=>true},{quietMs:1000},{quietMs:1000,verify:async()=>true,now:5},{quietMs:1000,verify:async()=>true,wall:5},{quietMs:Number.NaN,verify:async()=>true},{quietMs:3_600_001,verify:async()=>true},
  // The quiet period must outlast the binding's D1 deadline fence plus clock skew and margin (60 s).
  {quietMs:99_999,fenceMs:40_000,verify:async()=>true},{quietMs:180_000,fenceMs:0,verify:async()=>true}])expect(()=>implementation.createCorrectionDispatch(store,{recovery})).toThrow('Invalid correction dispatcher');
 expect(()=>implementation.createCorrectionDispatch(store,{recovery:{quietMs:180_000,fenceMs:40_000,verify:async()=>true}})).not.toThrow();
 for(const stallMs of[0,Number.NaN,600_001])expect(()=>implementation.createCorrectionDispatch(store,{stallMs})).toThrow('Invalid correction dispatcher');
});
it('the quiet period runs on the monotonic clock: a wall-clock jump neither opens it early nor stretches it',async()=>{
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true),{dispatch,tick,jumpWall,setClock}=healing(call,verify);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 jumpWall(600_000);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(verify).not.toHaveBeenCalled();
 setClock(Number.NaN);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(verify).not.toHaveBeenCalled();
 setClock(0);jumpWall(-1_200_000);tick(1000);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).toHaveBeenCalledTimes(1);
});
it('a wrapped transport failure or deadline is reported by its cause; a cyclic chain is bounded',async()=>{
 const deadline=Object.assign(Error('deadline'),{name:'D1DeadlineError'}),cyclic:any=Error('a');cyclic.cause=Error('b',{cause:cyclic});
 for(const [failure,reason]of[[Error('Native correction rejected; verify state',{cause:remoteUnknown()}),'remote_unknown'],[Error('outer',{cause:Error('middle',{cause:deadline})}),'deadline'],[cyclic,'other']]as const){
  const {dispatch,events}=healing(vi.fn().mockRejectedValueOnce(failure),vi.fn(async()=>true));
  await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(events[0]).toMatchObject({type:'latched',reason});
 }
});
it('an operation that never settles is reported once as stalled, and the lane stays owned',async()=>{
 const call=vi.fn(()=>new Promise(()=>{})),{dispatch,events}=healing(call,vi.fn(async()=>true),{},{stallMs:20});
 void dispatch.call('review_collaborator',args).catch(()=>{});await pause(60);
 expect(events).toEqual([{type:'stalled',reason:'operation_stalled',tool:'review_collaborator',sinceMs:WALL}]);
 expect(dispatch.status()).toMatchObject({busy:true,stalled:{tool:'review_collaborator',sinceMs:WALL}});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_busy; defer');await pause(40);expect(events).toHaveLength(1);
});
it('a settled operation clears its stall watch',async()=>{
 const held=deferred(),call=vi.fn(()=>held.promise),{dispatch,events}=healing(call,vi.fn(async()=>true),{},{stallMs:20});
 const first=dispatch.call('review_collaborator',args);held.resolve({status:'applied',changed:1});expect(await first).toEqual({status:'applied',changed:1});
 await pause(40);expect(events).toEqual([]);expect(dispatch.status()).toMatchObject({busy:false,stalled:null});
});

// Round 2 of the #1485 review.
it('a further unknown outcome while latched pushes recovery back by a full quiet period',async()=>{
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true),{dispatch,events,tick}=healing(call,verify);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 tick(900);dispatch.inhibit('drain_timeout'); // another commit-capable unknown during the latch
 tick(200);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown; verify current state');expect(verify).not.toHaveBeenCalled();
 tick(800);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).toHaveBeenCalledTimes(1);
 expect(dispatch.status().latch).toBeNull();expect(events.filter(e=>e.type==='latched')).toHaveLength(1);
});
it('an error whose properties throw still latches, as "other"',async()=>{
 const hostile=(prop:string)=>{const e=Error('x');Object.defineProperty(e,prop,{get(){throw Error('accessor');}});return e;};
 for(const prop of['cause','message','name']){
  const {dispatch,events}=healing(vi.fn().mockRejectedValueOnce(hostile(prop)),vi.fn(async()=>true));
  await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
  expect(dispatch.status()).toMatchObject({inhibited:true,latch:{reason:'other'}});expect(events[0]).toMatchObject({type:'latched',reason:'other'});
 }
});
it('inhibit latches writes with a fixed reason until a verified recovery (a fence that could not be proven)',async()=>{
 const call=vi.fn(async()=>({status:'applied',changed:1})),verify=vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),{dispatch,events,tick}=healing(call,verify);
 dispatch.inhibit('fence_unverified');
 expect(dispatch.status()).toMatchObject({inhibited:true,latch:{reason:'fence_unverified',tool:null}});expect(events[0]).toMatchObject({type:'latched',reason:'fence_unverified'});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(call).not.toHaveBeenCalled();
 tick(1000);await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(verify).toHaveBeenCalledTimes(1);
 tick(1000);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});
 expect(()=>dispatch.inhibit('Not A Code')).toThrow('Invalid correction dispatcher');
});

// Round 3 of the #1485 review.
it('a re-arm while the recovery check runs keeps writes latched: inhibit, or an invalid occupancy read',async()=>{
 for(const rearm of['inhibit','status']as const){
  let occupancy:unknown={pending:0};const check=deferred(),verify=vi.fn(()=>check.promise),call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1});
  const {dispatch,tick}=healing(call,verify,{whenIdle:async()=>{},status:()=>occupancy});
  await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');tick(1000);
  const attempt=dispatch.call('review_collaborator',args);await pause(0);expect(verify).toHaveBeenCalledTimes(1);
  if(rearm==='inhibit')dispatch.inhibit('fence_unverified');else{occupancy={pending:'x'};dispatch.status();occupancy={pending:0};}
  check.resolve(true);await expect(attempt).rejects.toThrow('writer_unknown; verify current state');
  expect(call).toHaveBeenCalledTimes(1);expect(dispatch.status()).toMatchObject({inhibited:true});expect(dispatch.status().latch).not.toBeNull();
 }
});
it('a known-looking deferral whose message getter throws still latches',async()=>{
 const hostile=new ReviewDeferred('writer_busy; defer');Object.defineProperty(hostile,'message',{get(){throw Error('accessor');}});
 const {dispatch}=healing(vi.fn().mockRejectedValueOnce(hostile),vi.fn(async()=>true));
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(dispatch.status()).toMatchObject({inhibited:true,latch:{tool:'review_collaborator'}});
});
it('passive invalid occupancy reads do not postpone recovery; the incident keeps its first time',async()=>{
 let occupancy:unknown={pending:0};const verify=vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1});
 const {dispatch,tick}=healing(call,verify,{whenIdle:async()=>{},status:()=>occupancy});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 tick(500);occupancy={pending:-1};for(let i=0;i<3;i++){dispatch.status();tick(100);}occupancy={pending:0};tick(200);
 // A failed check restarts the quiet period but keeps the incident's first time.
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(verify).toHaveBeenCalledTimes(1);expect(dispatch.status().latch).toMatchObject({sinceMs:WALL});
 tick(1000);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});expect(verify).toHaveBeenCalledTimes(2);
});
it('capabilities count the incident from its first unknown outcome and the recheck from the newest',async()=>{
 const caps={role:'grok_bot_corrections',storage:'d1',ready:true};
 const call=vi.fn().mockResolvedValueOnce(caps).mockRejectedValueOnce(remoteUnknown()).mockResolvedValue(caps),{dispatch,tick}=healing(call,vi.fn(async()=>true));
 expect(await dispatch.call('review_capabilities',{})).toEqual(caps);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 tick(900);dispatch.inhibit('drain_timeout');tick(600);
 // First unknown 1.5 s ago; the newest 0.6 s ago, so the recheck is 0.4 s away.
 expect(await dispatch.call('review_capabilities',{})).toEqual({...caps,ready:false,writer_latched:{reason:'remote_unknown',since_s_ago:1,recheck_in_s:1}});
});
it('a write refused because another process now owns the corrections writer latches as not_owner',async()=>{
 const notOwner=Error('Native correction rejected; verify state',{cause:Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)')});
 const {dispatch,events}=healing(vi.fn().mockRejectedValueOnce(notOwner),vi.fn(async()=>true));
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(events[0]).toMatchObject({type:'latched',reason:'not_owner'});
});
// Deploy hand-over (Oct 13): Render sends SIGTERM to the old process only after the new one is healthy. The old
// process released its lease only at the very end of its shutdown, after the reviewers' in-flight work, so Render
// killed it first, and the new process waited out the 300 s stale window plus the quiet period (about 7 minutes of
// refused writes after every worker deploy). Now the old process releases at once on SIGTERM (fail-closed: the
// fence refuses its later batches), and a process whose lane never dispatched anything takes over at its next tick.
const notOwnerRefusal=()=>Error('Native correction rejected; verify state',{cause:Error('D1_ERROR: correction_writer_not_owner: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)')});
it('a latch taken before the lane ever dispatched (a startup not_owner) is rechecked at the next tick, without the quiet period',async()=>{
 const call=vi.fn(async()=>({status:'applied',changed:1})),verify=vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),{dispatch,events}=healing(call,verify);
 dispatch.inhibit('not_owner');
 // A call still waits for the quiet period: the recheck runs only on the minute tick, so callers cannot drive it.
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');expect(verify).not.toHaveBeenCalled();
 // Nothing of this process can still commit, so the tick checks at once: the old owner still holds the lease...
 await dispatch.tick();expect(verify).toHaveBeenCalledTimes(1);expect(dispatch.status().inhibited).toBe(true);
 // ...and has released it by the next tick.
 await dispatch.tick();expect(verify).toHaveBeenCalledTimes(2);expect(dispatch.status()).toMatchObject({inhibited:false,latch:null});
 expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});
 expect(events.map(e=>e.type)).toEqual(['latched','recovery_failed','recovered']);
});
it('once the lane has dispatched anything, a write or a renewal, a later latch waits the full quiet period at a tick too',async()=>{
 for(const first of['write','renewal']as const){
  const renew=vi.fn(async()=>'owned' as const),call=vi.fn(async()=>({status:'applied',changed:1})),verify=vi.fn(async()=>true),{dispatch,tick}=healing(call,verify,{},{},{renew});
  if(first==='write')expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});else{await dispatch.tick();expect(renew).toHaveBeenCalledTimes(1);}
  dispatch.inhibit('not_owner');
  await dispatch.tick();expect(verify).not.toHaveBeenCalled();
  tick(1000);await dispatch.tick();expect(verify).toHaveBeenCalledTimes(1);expect(dispatch.status().inhibited).toBe(false);
 }
});
it('relinquish releases the lease at once, even with a write in flight; later calls and renewals stop; a fence refusal of that write does not fail close',async()=>{
 const held=deferred(),release=vi.fn(async()=>{}),renew=vi.fn(async()=>'owned' as const);
 const call=vi.fn(()=>held.promise),verify=vi.fn(async()=>true),{store,dispatch}=healing(call,verify,{},{},{release,renew});
 const inFlight=dispatch.call('review_collaborator',args);await pause(0);expect(call).toHaveBeenCalledTimes(1);
 expect(await dispatch.relinquish()).toBe(true);expect(release).toHaveBeenCalledTimes(1); // without waiting for the lane
 await expect(dispatch.call('review_snapshot',{stream_id:args.stream_id})).rejects.toThrow('writer_unavailable');expect(call).toHaveBeenCalledTimes(1);
 await dispatch.tick();expect(renew).not.toHaveBeenCalled();expect(verify).not.toHaveBeenCalled();
 // The fence refuses the in-flight batch now that the lease is released: it rolled back, nothing of ours can commit.
 held.reject(notOwnerRefusal());await expect(inFlight).rejects.toThrow('writer_unknown');expect(dispatch.status().latch).toMatchObject({reason:'not_owner'});
 await expect(dispatch.close()).resolves.toBeUndefined();expect(store.close).toHaveBeenCalledTimes(1);
 expect(await dispatch.relinquish()).toBe(true);expect(release).toHaveBeenCalledTimes(1); // once
});
// Rounds 1-3 of the #1497 review: a recovery check in flight at shutdown could claim the lease after the release.
// The release is final in D1 for its owner (a tombstone naming it; see correction-deadline-schema.test.mjs), so
// shutdown releases at once; a check that still passes cannot reopen writes, and its waiting call never dispatches.
it('relinquish during a recovery check releases at once; the check cannot reopen writes and the waiting call does not dispatch',async()=>{
 const check=deferred(),release=vi.fn(async()=>{}),verify=vi.fn(()=>check.promise);
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),{dispatch,tick,events}=healing(call,verify,{},{drainMs:5000},{release});
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');tick(1000);
 const waiting=dispatch.call('review_collaborator',args);await pause(0);expect(verify).toHaveBeenCalledTimes(1);
 expect(await dispatch.relinquish()).toBe(true);expect(release).toHaveBeenCalledTimes(1); // not waiting for the check
 check.resolve(true);
 await expect(waiting).rejects.toThrow('writer_unavailable');expect(call).toHaveBeenCalledTimes(1);
 // Cancelled by shutdown, not failed: nothing reports a recovery failure that nothing will retry (round 4).
 expect(events.map(e=>e.type)).toEqual(['latched']);
 expect(dispatch.status().inhibited).toBe(true); // the latch stays: this process writes nothing more
 await expect(dispatch.close()).resolves.toBeUndefined();
});
it('the shutdown release is bounded',async()=>{
 const release=vi.fn(()=>new Promise<void>(()=>{})),{dispatch}=healing(vi.fn(),vi.fn(async()=>true),{},{drainMs:200},{release});
 const started=performance.now();expect(await dispatch.relinquish()).toBe(false);
 expect(performance.now()-started).toBeLessThan(400);
});
it('a release that fails, or no release policy, keeps the old close: a latched lane still fails it',async()=>{
 for(const policy of[{release:vi.fn(async()=>{throw remoteUnknown();})},{}]){
  const call=vi.fn().mockRejectedValueOnce(remoteUnknown()),{dispatch}=healing(call,vi.fn(async()=>true),{},{},policy);
  await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
  expect(await dispatch.relinquish()).toBe(false);
  await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unavailable');
  await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');
 }
 expect(()=>implementation.createCorrectionDispatch({call:vi.fn(),close:vi.fn()},{recovery:{quietMs:180_000,verify:async()=>true,release:5} as any})).toThrow('Invalid correction dispatcher');
});
it('a tick that finds the lease lost latches as not_owner',async()=>{
 const renew=vi.fn().mockResolvedValueOnce('owned').mockResolvedValue('not_owner'),call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue({status:'applied',changed:1}),verify=vi.fn(async()=>true);
 const {dispatch,tick,events}=healing(call,verify,{},{},{renew});
 await dispatch.tick();expect(renew).toHaveBeenCalledTimes(1);expect(dispatch.status().inhibited).toBe(false);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 tick(1000);expect(await dispatch.call('review_collaborator',args)).toEqual({status:'applied',changed:1});
 // A tick finds the lease lost: latched as not_owner, recoverable at the next due check.
 await dispatch.tick();expect(dispatch.status()).toMatchObject({inhibited:true,latch:{reason:'not_owner',tool:null}});expect(events.at(-1)).toMatchObject({type:'latched',reason:'not_owner'});
});
it('the first call after the quiet period runs the recovery check, a read included; capabilities answer locally while it fails',async()=>{
 const caps={role:'grok_bot_corrections',storage:'d1',ready:true};
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue(caps),verify=vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),{dispatch,tick,events}=healing(call,verify);
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 tick(500);expect(await dispatch.call('review_capabilities',{})).toMatchObject({ready:false});expect(verify).not.toHaveBeenCalled();
 tick(500);expect(await dispatch.call('review_capabilities',{})).toMatchObject({ready:false,writer_latched:{recheck_in_s:1}});expect(verify).toHaveBeenCalledTimes(1);
 expect(call).toHaveBeenCalledTimes(1); // answered locally while the check fails
 tick(1000);expect(await dispatch.call('review_capabilities',{})).toEqual(caps);expect(verify).toHaveBeenCalledTimes(2);expect(call).toHaveBeenCalledTimes(2);
 expect(dispatch.status().latch).toBeNull();expect(events.map(e=>e.type)).toEqual(['latched','recovery_failed','recovered']);
});

// Round 4 of the #1485 review.
it('while latched every tool waits for recovery before any admission; capabilities answer locally from the last answer',async()=>{
 const caps={role:'grok_bot_corrections',storage:'d1',ready:true};
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()).mockResolvedValue(caps),{dispatch}=healing(call,vi.fn(async()=>true));
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');
 for(const [name,input]of[['review_snapshot',{stream_id:args.stream_id}],['review_find_collaborators',{stream_id:args.stream_id}],['review_twitch_lookup',{login:'fps_shaka'}],['review_event_snapshot',{event_id:args.stream_id}]]as const)
  await expect(dispatch.call(name,input)).rejects.toThrow('writer_unknown; verify current state');
 // No answer seen yet: a minimal latched answer, still no D1.
 expect(await dispatch.call('review_capabilities',{})).toEqual({ready:false,writer_latched:{reason:'remote_unknown',since_s_ago:0,recheck_in_s:1}});
 expect(call).toHaveBeenCalledTimes(1);
});
it('a tick renews the lease through the lane: an unknown renewal latches like an unknown write; busy or closed lanes are skipped',async()=>{
 const renew=vi.fn().mockResolvedValueOnce('owned').mockRejectedValueOnce(remoteUnknown()).mockResolvedValue('owned'),held=deferred();
 const call=vi.fn(()=>held.promise),verify=vi.fn(async()=>true),{dispatch,tick,events}=healing(call,verify,{},{},{renew});
 await dispatch.tick();expect(renew).toHaveBeenCalledTimes(1);
 const busy=dispatch.call('review_collaborator',args);await dispatch.tick();expect(renew).toHaveBeenCalledTimes(1); // the lane is owned
 held.resolve({status:'applied',changed:1});await busy;
 await dispatch.tick();expect(renew).toHaveBeenCalledTimes(2);expect(dispatch.status()).toMatchObject({inhibited:true,latch:{reason:'remote_unknown',tool:null}});expect(events.at(-1)).toMatchObject({type:'latched'});
 // While latched a tick does not renew; once due it runs the recovery check, with no caller.
 tick(500);await dispatch.tick();expect(verify).not.toHaveBeenCalled();expect(renew).toHaveBeenCalledTimes(2);
 tick(500);await dispatch.tick();expect(verify).toHaveBeenCalledTimes(1);expect(dispatch.status()).toMatchObject({inhibited:false,latch:null});
 await dispatch.close();await dispatch.tick();expect(renew).toHaveBeenCalledTimes(2);
});
it('a tick without a renewal policy is a no-op unless recovery is due',async()=>{
 const call=vi.fn().mockRejectedValueOnce(remoteUnknown()),verify=vi.fn().mockResolvedValue(false),{dispatch,tick}=healing(call,verify);
 await dispatch.tick();expect(verify).not.toHaveBeenCalled();
 await expect(dispatch.call('review_collaborator',args)).rejects.toThrow('writer_unknown');tick(1000);
 await dispatch.tick();expect(verify).toHaveBeenCalledTimes(1);expect(dispatch.status().inhibited).toBe(true);
 await dispatch.tick();expect(verify).toHaveBeenCalledTimes(1); // the failed check restarted the quiet period
});
