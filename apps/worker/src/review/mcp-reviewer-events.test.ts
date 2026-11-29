import {createHash} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {McpOAuthSession} from './mcp-oauth';
import type {PersistentReviewerEventStore,ReviewEventSubscription,VerificationReservationInput,
  VerifiedSubscriptionInput,DeliveryReservationInput,DeliveryCompletionInput,OwnedUnsubscribeInput} from './mcp-reviewer-events';
const webhook=vi.hoisted(()=>({verify:vi.fn(),send:vi.fn()}));
vi.mock('./mcp-webhook',()=>({verifyReviewCallback:webhook.verify,sendReviewWebhook:webhook.send}));
import {createReviewerEventCoordinator,ReviewerEventError} from './mcp-reviewer-events';
import {createReviewerEventTicker} from './mcp-reviewer-event-ticker';

// Plan precedes these tests. This explicit test-only fake represents the future
// CAS adapter contract; it is NOT a production durable/encrypted store proof.
const DAY=86400000,time=Date.parse('2026-10-05T00:00:00Z');
const identity={subject:'11111111-1111-4111-8111-111111111111',clientId:'22222222-2222-4222-8222-222222222222',audience:'https://reviewer.fixture.invalid/mcp/batch'};
const source={commit:'a'.repeat(40),runtimeManifestSha256:'b'.repeat(64),bootstrapSha256:'c'.repeat(64)};
const callback='https://callback.fixture.invalid/private?opaque=fixture';
const secret='whsec_'+Buffer.alloc(32,7).toString('base64');
const session=(now=time,id='33333333-3333-4333-8333-333333333333'):McpOAuthSession=>({...identity,sessionId:id,issuedAt:Math.floor(now/1000),expiresAt:Math.floor(now/1000)+3600});
const subscribeInput=(role='batch',extras:Record<string,unknown>={})=>({name:role==='batch'?'review.pickup_slot':'review.sweep_slot',arguments:{},delivery:{mode:'webhook',url:callback,secret},cursor:null,...extras});
const unsubscribeInput=(role='batch')=>({name:role==='batch'?'review.pickup_slot':'review.sweep_slot',arguments:{},delivery:{mode:'webhook',url:callback}});
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
class FixtureStore implements PersistentReviewerEventStore {
  persistence='durable' as const;encryptedCredentials=true as const;
  subscription:ReviewEventSubscription|null=null;version=0;verificationCount=0;verificationDay=-1;lastVerification=-Infinity;
  verification:VerificationReservationInput&{reservationId:string,reservedAt:number,expectedVersion:number|null}|undefined;
  outbox=new Map<string,{id:string,attempt:number,lastAttempt:number,event:DeliveryReservationInput['event'],state:string,version:number}>();
  beginVerification=vi.fn(async(input:VerificationReservationInput)=>{
    const day=Math.floor(input.now/DAY);if(day>this.verificationDay){this.verificationDay=day;this.verificationCount=0;}
    if(day<this.verificationDay||this.verificationCount>=4||input.now-this.lastVerification<600000)return {status:'denied' as const,reason:'limit' as const};
    if(this.subscription&&this.subscription.id!==input.id)return {status:'denied' as const,reason:'conflict' as const};
    this.verificationCount++;this.lastVerification=input.now;
    this.verification={...input,reservationId:'verification_reservation_'+this.verificationCount,reservedAt:input.now,expectedVersion:this.subscription?.version??null};
    return {status:'reserved' as const,reservationId:this.verification.reservationId,reservedAt:input.now,expectedVersion:this.verification.expectedVersion};
  });
  commitSubscription=vi.fn(async(input:VerifiedSubscriptionInput)=>{
    const reservation=this.verification;
    if(!reservation||reservation.reservationId!==input.reservationId||input.now-reservation.reservedAt>=30000||
      input.expectedVersion!==(this.subscription?.version??null)||input.secretDigest!==reservation.secretDigest||
      input.authorizationRevision!==reservation.authorizationRevision||hash(input.source)!==hash(reservation.source))return {status:'denied' as const};
    this.subscription={role:input.role,id:input.id,identity:input.identity,session:input.session,source:input.source,
      authorizationRevision:input.authorizationRevision,callback:input.callback,secret:input.secret,
      version:++this.version,issuedAt:reservation.reservedAt,expiresAt:input.expiresAt};
    this.verification=undefined;return {status:'committed' as const,subscription:this.subscription};
  });
  readSubscription=vi.fn(async()=>this.subscription);
  removeSubscription=vi.fn(async(input:OwnedUnsubscribeInput)=>{
    if(this.subscription&&(this.subscription.id!==input.id||hash(this.subscription.identity)!==hash(input.identity)))return false;
    this.subscription=null;this.version++;return true;
  });
  reserveDelivery=vi.fn(async(input:DeliveryReservationInput)=>{
    if(!this.subscription||this.subscription.version!==input.version||this.subscription.expiresAt<=input.now)return {status:'denied' as const};
    const prior=this.outbox.get(input.slot);
    if(prior&&(prior.state!=='retryable'||prior.attempt>=3||input.now-prior.lastAttempt<30000||
      prior.version!==input.version||hash(prior.event)!==hash(input.event)))return {status:'denied' as const};
    const attempt=(prior?.attempt??0)+1,id='delivery_reservation_'+attempt;
    this.outbox.set(input.slot,{id,attempt,lastAttempt:input.now,event:input.event,state:'reserved',version:input.version});
    return {status:'reserved' as const,reservationId:id,attempt,event:input.event};
  });
  confirmDelivery=vi.fn(async(input:DeliveryReservationInput&{reservationId:string})=>{
    const row=this.outbox.get(input.slot);
    if(!this.subscription||this.subscription.version!==input.version||this.subscription.expiresAt<=input.now||
      this.subscription.authorizationRevision!==input.authorizationRevision||!row||row.id!==input.reservationId||row.state!=='reserved')return false;
    row.state='dispatching';return true;
  });
  completeDelivery=vi.fn(async(input:DeliveryCompletionInput)=>{
    const row=this.outbox.get(input.slot);if(!row||row.id!==input.reservationId)return false;
    row.state=input.outcome;return true;
  });
}
function fixture(role:'batch'|'scheduled'='batch'){
  const store=new FixtureStore(),clock={now:time};
  const authorize=vi.fn(async(_session:McpOAuthSession)=>({active:true as const,revision:'consent_generation_1'}));
  const options={role,identity,source,store,authorize,now:()=>clock.now};
  return {store,clock,authorize,options,coordinator:createReviewerEventCoordinator(options),
    async subscribed(ttlMs?:number){await this.coordinator.subscribe(session(clock.now),subscribeInput(role,ttlMs?{ttlMs}:{}));}};
}
beforeEach(()=>{
  webhook.verify.mockReset().mockResolvedValue({status:'verified',attempted:true,body_bytes:81,response_bytes:59,http_status:200,retry:false});
  webhook.send.mockReset().mockResolvedValue({status:'accepted',attempted:true,body_bytes:550,response_bytes:0,http_status:204,retry:false});
});
afterEach(()=>vi.useRealTimers());

function deferred<T>(){let resolve!:(value:T)=>void,reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
function composeTicker(f:ReturnType<typeof fixture>){
  const control={persistence:'durable' as const,reserveControl:vi.fn(async()=>identity.subject),completeControl:vi.fn(async()=>true)};
  const ticker=createReviewerEventTicker({role:'batch',coordinator:f.coordinator,control,now:()=>f.clock.now});
  // The pre-fix integration closes only the ticker. This compatibility spelling
  // makes RED exercise its premature successful drain, not a missing-method throw.
  const close=()=>Promise.all([ticker.close(),(f.coordinator as unknown as {close?:()=>Promise<void>}).close?.()]);
  return {ticker,control,close};
}

describe('nested coordinator lifecycle composed with the actual ticker',()=>{
  it.each(['read','authorize','confirm'] as const)('retains timed-out %s work through close and late resolution',async stage=>{
    const f=fixture();await f.subscribed();vi.useFakeTimers();
    const held=deferred<unknown>();
    if(stage==='read')f.store.readSubscription.mockReturnValueOnce(held.promise as Promise<ReviewEventSubscription|null>);
    if(stage==='authorize')f.authorize.mockReturnValueOnce(held.promise as Promise<{active:true;revision:string}>);
    if(stage==='confirm')f.store.confirmDelivery.mockReturnValueOnce(held.promise as Promise<boolean>);
    const composed=composeTicker(f),running=composed.ticker.tick();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await running).toMatchObject({status:'recorded',delivery:{status:stage==='confirm'?'unknown':'blocked',retry:false},retry:false});
    let drained=false;const closing=composed.close().then(()=>{drained=true;});
    try{
      await vi.advanceTimersByTimeAsync(1);expect(drained).toBe(false);
      await expect(f.coordinator.listEvents(session())).rejects.toMatchObject({code:'store_unavailable'});
      expect(await composed.ticker.tick()).toMatchObject({status:'skipped',reason:'closed'});
      expect(webhook.send).not.toHaveBeenCalled();expect(composed.control.reserveControl).toHaveBeenCalledTimes(1);expect(composed.control.completeControl).toHaveBeenCalledTimes(1);
    }finally{
      held.resolve(stage==='read'?null:stage==='authorize'?{active:true,revision:'consent_generation_1'}:false);
      await vi.advanceTimersByTimeAsync(0);await closing;
    }
    expect(drained).toBe(true);expect(webhook.send).not.toHaveBeenCalled();
  });
  it('retains an uncertain subscription commit and its consumed verification after the outer rejection',async()=>{
    const f=fixture(),held=deferred<{status:'denied'}>();vi.useFakeTimers();
    f.store.commitSubscription.mockReturnValueOnce(held.promise);
    const subscribing=expect(f.coordinator.subscribe(session(),subscribeInput())).rejects.toMatchObject({code:'unknown'});
    await vi.advanceTimersByTimeAsync(5000);await subscribing;
    const composed=composeTicker(f);let drained=false;const closing=composed.close().then(()=>{drained=true;});
    try{await vi.advanceTimersByTimeAsync(1);expect(drained).toBe(false);expect(f.store.verificationCount).toBe(1);expect(f.store.commitSubscription).toHaveBeenCalledTimes(1);}
    finally{held.resolve({status:'denied'});await vi.advanceTimersByTimeAsync(0);await closing;}
    expect(f.store.subscription).toBeNull();expect(webhook.verify).toHaveBeenCalledTimes(1);expect(webhook.send).not.toHaveBeenCalled();
  });
  it('retains occupied admissions after acknowledgement timeout and drains a late rejection without replay',async()=>{
    const f=fixture(),held=deferred<{active:true;revision:string}>();vi.useFakeTimers();f.authorize.mockReturnValue(held.promise);
    const first=expect(f.coordinator.listEvents(session())).rejects.toMatchObject({code:'unauthorized'});
    const second=expect(f.coordinator.listEvents(session())).rejects.toMatchObject({code:'unauthorized'});
    await vi.advanceTimersByTimeAsync(5000);await Promise.all([first,second]);
    try{
      const third=expect(f.coordinator.listEvents(session())).rejects.toMatchObject({code:'store_unavailable'});
      void third.catch(()=>{});
      await vi.advanceTimersByTimeAsync(5000);await third;
      expect(f.authorize).toHaveBeenCalledTimes(2);
    }finally{held.reject(new Error('owned private native failure'));await vi.advanceTimersByTimeAsync(0);await composeTicker(f).close();}
    expect(f.authorize).toHaveBeenCalledTimes(2);expect(webhook.send).not.toHaveBeenCalled();
  });
  it('reports incomplete drain at the bound without forgetting the held dependency',async()=>{
    const f=fixture(),held=deferred<ReviewEventSubscription|null>();vi.useFakeTimers();f.store.readSubscription.mockReturnValueOnce(held.promise);
    const composed=composeTicker(f),running=composed.ticker.tick();await vi.advanceTimersByTimeAsync(5000);await running;
    const rejected=expect(composed.close()).rejects.toThrow('Reviewer event coordinator drain incomplete');
    void rejected.catch(()=>{});
    try{await vi.advanceTimersByTimeAsync(55000);await rejected;expect(f.store.readSubscription).toHaveBeenCalledTimes(1);expect(webhook.send).not.toHaveBeenCalled();}
    finally{held.resolve(null);await vi.advanceTimersByTimeAsync(0);await composed.close();}
  });
});

describe('import-inert role-bound persistent reviewer event coordinator',()=>{
  it('does nothing on construction and refuses missing, volatile or unencrypted stores',()=>{
    const f=fixture();expect(f.authorize).not.toHaveBeenCalled();expect(f.store.readSubscription).not.toHaveBeenCalled();
    expect(webhook.verify).not.toHaveBeenCalled();expect(webhook.send).not.toHaveBeenCalled();
    for(const store of [undefined,{...f.store,persistence:'memory'},{...f.store,encryptedCredentials:false},{}])
      expect(()=>createReviewerEventCoordinator({...f.options,store} as never)).toThrow(ReviewerEventError);
  });
  it.each(['batch','scheduled'] as const)('publishes exactly the fixed %s event with empty arguments and no replay',async role=>{
    const f=fixture(role),catalog=await f.coordinator.listEvents(session());
    expect(catalog.events).toHaveLength(1);expect(catalog.nextCursor).toBeNull();
    expect(catalog.events[0]!.name).toBe(role==='batch'?'review.pickup_slot':'review.sweep_slot');
    expect(catalog.events[0]!.inputSchema).toEqual({type:'object',properties:{},additionalProperties:false});
    expect(catalog.events[0]!.delivery).toEqual(['webhook']);expect(webhook.send).not.toHaveBeenCalled();
  });
  it('verifies after durable reservation and before immutable subscription CAS commit',async()=>{
    const f=fixture();let seen=false;
    webhook.verify.mockImplementation(async()=>{expect(f.store.beginVerification).toHaveBeenCalledTimes(1);expect(f.store.commitSubscription).not.toHaveBeenCalled();seen=true;return {status:'verified',attempted:true,body_bytes:81,response_bytes:59,retry:false};});
    const result=await f.coordinator.subscribe(session(),subscribeInput());
    expect(seen).toBe(true);expect(result).toEqual({id:f.store.subscription!.id,refreshBefore:'2026-10-06T00:00:00.000Z',cursor:null,truncated:false});
    expect(f.store.subscription).toMatchObject({role:'batch',source,session:session(),authorizationRevision:'consent_generation_1',expiresAt:time+DAY});
    expect(JSON.stringify(result)).not.toContain(secret);expect(JSON.stringify(result)).not.toContain(callback);
    expect(f.authorize).toHaveBeenCalledTimes(2);
  });
  it('binds deterministic IDs to owner/client/resource/role/callback and never token/session generation',async()=>{
    const a=fixture(),b=fixture();await a.subscribed();await b.subscribed();expect(a.store.subscription!.id).toBe(b.store.subscription!.id);
    const expected='review_sub_'+hash([identity.subject,identity.clientId,identity.audience,'batch','review.pickup_slot',callback,'{}']);
    expect(a.store.subscription!.id).toBe(expected);
    const changed=fixture('scheduled');await changed.subscribed();expect(changed.store.subscription!.id).not.toBe(expected);
  });
  it.each([{ttlMs:0},{ttlMs:59999},{ttlMs:DAY+1},{ttlMs:Infinity},{ttlMs:1.5},{arguments:{role:'scheduled'}},
    {cursor:'history'},{name:'arbitrary.event'},{cadence:'PT1M'}])('rejects malformed subscribe %# before verification/store',async extras=>{
    const f=fixture();await expect(f.coordinator.subscribe(session(),subscribeInput('batch',extras))).rejects.toBeInstanceOf(ReviewerEventError);
    expect(f.store.beginVerification).not.toHaveBeenCalled();expect(webhook.verify).not.toHaveBeenCalled();
  });
  it('grants a requested finite one-minute TTL and bounds null to24h',async()=>{
    const f=fixture();await f.coordinator.subscribe(session(),subscribeInput('batch',{ttlMs:60000}));expect(f.store.subscription!.expiresAt).toBe(time+60000);
    const g=fixture();await g.coordinator.subscribe(session(),subscribeInput('batch',{ttlMs:null}));expect(g.store.subscription!.expiresAt).toBe(time+DAY);
  });
  it('rejects wrong/expired/future identity proof before any callback',async()=>{
    const f=fixture();for(const principal of [{...session(),subject:'44444444-4444-4444-8444-444444444444'},
      {...session(),clientId:'44444444-4444-4444-8444-444444444444'}, {...session(),audience:'https://other.fixture.invalid/mcp'},
      {...session(),sessionId:''},{...session(),expiresAt:time/1000},{...session(),issuedAt:time/1000+31}]){
      await expect(f.coordinator.subscribe(principal,subscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);
    }expect(webhook.verify).not.toHaveBeenCalled();expect(f.store.beginVerification).not.toHaveBeenCalled();
  });
  it('never activates after failed callback, revoked consent or changed revision while verifying',async()=>{
    const failed=fixture();webhook.verify.mockResolvedValueOnce({status:'failed',reason:'challenge_failed',attempted:true,retry:false,body_bytes:81,response_bytes:0});
    await expect(failed.coordinator.subscribe(session(),subscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);expect(failed.store.commitSubscription).not.toHaveBeenCalled();
    for(const result of [{active:false},{active:true,revision:'consent_generation_2'}]){
      const f=fixture();f.authorize.mockResolvedValueOnce({active:true,revision:'consent_generation_1'}).mockResolvedValueOnce(result as never);
      await expect(f.coordinator.subscribe(session(),subscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);
      expect(f.store.commitSubscription).not.toHaveBeenCalled();
    }
  });
  it('enforces persistent refresh attempt caps across restarted coordinators',async()=>{
    const f=fixture();await f.subscribed();
    await expect(f.coordinator.subscribe(session(),subscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);expect(webhook.verify).toHaveBeenCalledTimes(1);
    for(let i=1;i<4;i++){f.clock.now=time+i*600000;await createReviewerEventCoordinator(f.options).subscribe(session(f.clock.now),subscribeInput());}
    f.clock.now+=600000;await expect(createReviewerEventCoordinator(f.options).subscribe(session(f.clock.now),subscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);
    expect(webhook.verify).toHaveBeenCalledTimes(4);expect(f.store.verificationCount).toBe(4);
  });
  it('allows explicit fresh verified session generation refresh without silently adopting it in delivery',async()=>{
    const f=fixture();await f.subscribed();const oldVersion=f.store.subscription!.version;
    f.clock.now+=600000;f.authorize.mockResolvedValue({active:true,revision:'consent_generation_2'});
    const next=session(f.clock.now,'44444444-4444-4444-8444-444444444444');
    await f.coordinator.subscribe(next,subscribeInput());expect(webhook.verify).toHaveBeenCalledTimes(2);
    expect(f.store.subscription).toMatchObject({session:next,authorizationRevision:'consent_generation_2',version:oldVersion+1});
  });
  it('refuses callback replacement and lost/invalid verification CAS acknowledgements',async()=>{
    const f=fixture();await f.subscribed();f.clock.now+=600000;
    await expect(f.coordinator.subscribe(session(f.clock.now),{...subscribeInput(),delivery:{mode:'webhook',url:'https://other.fixture.invalid/callback',secret}})).rejects.toBeInstanceOf(ReviewerEventError);expect(webhook.verify).toHaveBeenCalledTimes(1);
    const g=fixture();g.store.commitSubscription.mockResolvedValueOnce({status:'denied'});
    await expect(g.coordinator.subscribe(session(),subscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);
  });
  it('allows all48 actual UTC half-hours and skips stale slots without store work',async()=>{
    const f=fixture();await f.subscribed();
    for(let slot=0;slot<48;slot++){
      f.clock.now=time+slot*1800000;expect((await f.coordinator.deliverCurrentSlot()).status).toBe('accepted');
      const reads=f.store.readSubscription.mock.calls.length;f.clock.now+=300000;
      expect((await f.coordinator.deliverCurrentSlot()).status).toBe('not_due');expect(f.store.readSubscription.mock.calls.length).toBe(reads);
    }expect(webhook.send).toHaveBeenCalledTimes(48);expect(f.store.outbox.size).toBe(48);
  });
  it('allows exactly eight JST scheduled slots, no catch-up at other UTC hours',async()=>{
    const f=fixture('scheduled');await f.subscribed();const expected=[0,3,6,9,11,12,13,14];
    for(let hour=0;hour<24;hour++){f.clock.now=time+hour*3600000;const result=await f.coordinator.deliverCurrentSlot();expect(result.status).toBe(expected.includes(hour)?'accepted':'not_due');}
    expect(webhook.send).toHaveBeenCalledTimes(8);
  });
  it('persists the stable immutable outbox before POST and stops after accepted',async()=>{
    const f=fixture();await f.subscribed();
    webhook.send.mockImplementation(async(_url,_secret,_id,event)=>{expect(f.store.outbox.get(event.timestamp)?.state).toBe('dispatching');expect(f.store.reserveDelivery).toHaveBeenCalledTimes(1);
      expect(event).toMatchObject({name:'review.pickup_slot',timestamp:'2026-10-05T00:00:00.000Z',data:{role:'batch',slot:'2026-10-05T00:00:00.000Z',source_commit:source.commit,runtime_manifest_sha256:source.runtimeManifestSha256,bootstrap_sha256:source.bootstrapSha256},cursor:null});
      expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(1024);return {status:'accepted',attempted:true,body_bytes:550,response_bytes:0,retry:false};});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('accepted');
    expect((await createReviewerEventCoordinator(f.options).deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).toHaveBeenCalledTimes(1);
  });
  it('limits explicit rejected retries to3 with30s spacing across restarts and stable IDs',async()=>{
    const f=fixture();await f.subscribed();webhook.send.mockResolvedValue({status:'failed',reason:'http_rejected',attempted:true,http_status:503,body_bytes:550,response_bytes:0,retry:false});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('rejected');
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('blocked');
    for(let n=1;n<3;n++){f.clock.now+=30000;expect((await createReviewerEventCoordinator(f.options).deliverCurrentSlot()).status).toBe('rejected');}
    f.clock.now+=30000;expect((await f.coordinator.deliverCurrentSlot()).status).toBe('blocked');
    expect(webhook.send).toHaveBeenCalledTimes(3);expect(new Set(webhook.send.mock.calls.map(call=>call[3].eventId)).size).toBe(1);
  });
  it.each(['timeout','transport_failed'])('never replays dispatched unknown %s',async reason=>{
    const f=fixture();await f.subscribed();webhook.send.mockResolvedValue({status:'failed',reason,attempted:true,body_bytes:550,response_bytes:0,retry:false});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('unknown');f.clock.now+=30000;
    expect((await createReviewerEventCoordinator(f.options).deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).toHaveBeenCalledTimes(1);
  });
  it('records dispatched HTTP200 response overflow as unknown, never definite rejection or replay',async()=>{
    const f=fixture();await f.subscribed();
    webhook.send.mockResolvedValue({status:'failed',reason:'response_limit',attempted:true,http_status:200,body_bytes:550,response_bytes:5000,retry:false});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('unknown');
    expect(f.store.outbox.get('2026-10-05T00:00:00.000Z')!.state).toBe('unknown');
    f.clock.now+=30000;expect((await createReviewerEventCoordinator(f.options).deliverCurrentSlot()).status).toBe('blocked');
    expect(webhook.send).toHaveBeenCalledTimes(1);
  });
  it('allows a bounded later pre-dispatch DNS attempt without an automatic retry',async()=>{
    const f=fixture();await f.subscribed();webhook.send.mockResolvedValueOnce({status:'failed',reason:'dns_failed',attempted:false,body_bytes:550,response_bytes:0,retry:false});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('rejected');expect(webhook.send).toHaveBeenCalledTimes(1);
    f.clock.now+=30000;expect((await f.coordinator.deliverCurrentSlot()).status).toBe('accepted');expect(webhook.send).toHaveBeenCalledTimes(2);
  });
  it.each([{active:false},{active:true,revision:'consent_generation_2'}])('makes zero POSTs after revoked or changed authorization %#',async authorization=>{
    const f=fixture();await f.subscribed();f.authorize.mockResolvedValue(authorization as never);
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).not.toHaveBeenCalled();
    expect(f.store.subscription!.authorizationRevision).toBe('consent_generation_1');
  });
  it('rechecks the stored session immediately after reservation and blocks a mid-flight generation change',async()=>{
    const f=fixture();await f.subscribed();f.authorize.mockClear().mockResolvedValueOnce({active:true,revision:'consent_generation_1'}).mockResolvedValueOnce({active:true,revision:'consent_generation_2'});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('blocked');expect(f.store.reserveDelivery).toHaveBeenCalledTimes(1);
    expect(f.authorize).toHaveBeenLastCalledWith(session());expect(webhook.send).not.toHaveBeenCalled();
  });
  it('detects unsubscribe/version races in final reservation confirmation before POST',async()=>{
    const f=fixture();await f.subscribed();f.authorize.mockClear().mockResolvedValueOnce({active:true,revision:'consent_generation_1'}).mockImplementationOnce(async()=>{f.store.subscription=null;return {active:true,revision:'consent_generation_1'};});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).not.toHaveBeenCalled();
  });
  it('reports unknown on lost completion acknowledgement and never replays its dispatching row',async()=>{
    const f=fixture();await f.subscribed();f.store.completeDelivery.mockResolvedValueOnce(false);
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('unknown');f.clock.now+=30000;
    expect((await createReviewerEventCoordinator(f.options).deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).toHaveBeenCalledTimes(1);
  });
  it('blocks expired, source-swapped or malformed durable subscriptions with zero POST',async()=>{
    const f=fixture();await f.subscribed();f.store.subscription!.expiresAt=time;
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).not.toHaveBeenCalled();
    for(const change of [{source:{...source,commit:'d'.repeat(40)}},{version:0},{secret:'bad'}]){
      const g=fixture();await g.subscribed();Object.assign(g.store.subscription!,change);
      expect((await g.coordinator.deliverCurrentSlot()).status).toBe('blocked');expect(webhook.send).not.toHaveBeenCalled();
    }
  });
  it('unsubscribes only the same authorized owner/client and denies replay afterwards',async()=>{
    const f=fixture();await f.subscribed();
    await expect(f.coordinator.unsubscribe({...session(),clientId:'44444444-4444-4444-8444-444444444444'},unsubscribeInput())).rejects.toBeInstanceOf(ReviewerEventError);
    expect(f.store.subscription).not.toBeNull();expect(await f.coordinator.unsubscribe(session(),unsubscribeInput())).toEqual({});
    expect((await f.coordinator.deliverCurrentSlot()).status).toBe('unsubscribed');expect(webhook.send).not.toHaveBeenCalled();
  });
  it('returns safe fixed receipts/errors without secret, callback, session or raw storage error',async()=>{
    const f=fixture();await f.subscribed();const accepted=await f.coordinator.deliverCurrentSlot();
    for(const forbidden of [secret,callback,session().sessionId,identity.subject])expect(JSON.stringify(accepted)).not.toContain(forbidden);
    f.clock.now+=1800000;f.store.readSubscription.mockRejectedValueOnce(new Error(secret+' '+callback));
    const blocked=await f.coordinator.deliverCurrentSlot();expect(blocked.status).toBe('blocked');expect(JSON.stringify(blocked)).not.toContain(secret);expect(JSON.stringify(blocked)).not.toContain(callback);
  });
});
