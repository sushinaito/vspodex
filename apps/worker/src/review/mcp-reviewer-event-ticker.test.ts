import {afterEach,describe,expect,it,vi} from 'vitest';
import type {ReviewerEventDeliveryReceipt} from './mcp-reviewer-events';
import {createReviewerEventTicker} from './mcp-reviewer-event-ticker';

// Explicit local seam doubles; these tests make no durability, native cadence,
// callback or production-activation claim. The failure/quota plan precedes them.
const START=Date.parse('2026-10-05T00:00:00Z');
const UUID='11111111-1111-4111-8111-111111111111';
const ID='review_evt_'+'a'.repeat(64);
function deferred<T>(){let resolve!:(value:T)=>void;let reject!:(reason:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function fixture(role:'batch'|'scheduled'='batch'){
  const clock={now:START},order:string[]=[];
  const coordinator={deliverCurrentSlot:vi.fn(async():Promise<ReviewerEventDeliveryReceipt>=>{order.push('deliver');return {status:'accepted',slot:new Date(clock.now).toISOString(),event_id:ID,attempt:1,body_bytes:550,response_bytes:0,retry:false};})};
  const control={persistence:'durable' as const,
    reserveControl:vi.fn(async()=>{order.push('reserve');return UUID as string|undefined;}),
    completeControl:vi.fn(async()=>{order.push('complete');return true;})};
  const options={role,coordinator,control,now:()=>clock.now};
  return {clock,order,coordinator,control,options,ticker:createReviewerEventTicker(options)};
}
afterEach(()=>vi.useRealTimers());

describe('bounded import-inert reviewer event ticker',()=>{
  it('constructs without work and refuses invalid or volatile composition',()=>{
    const f=fixture();expect(f.control.reserveControl).not.toHaveBeenCalled();expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();
    for(const options of [{...f.options,role:'admin'},{...f.options,control:{...f.control,persistence:'memory'}},
      {...f.options,control:{}},{...f.options,coordinator:{}},{...f.options,now:1},{...f.options,interval:30000}])
      expect(()=>createReviewerEventTicker(options as never)).toThrow('Reviewer event ticker configuration invalid');
  });
  it('requires a durable control reservation before any coordinator work and charges exact safe receipt bytes',async()=>{
    const f=fixture(),result=await f.ticker.tick();
    expect(f.order).toEqual(['reserve','deliver','complete']);
    expect(f.control.reserveControl).toHaveBeenCalledWith({role:'batch',kind:'event',maximumResponseBytes:32768});
    expect(result).toMatchObject({protocol:'tsukimi-review-event-ticker/v1',role:'batch',status:'recorded',slot:'2026-10-05T00:00:00.000Z',delivery:{status:'accepted'},retry:false});
    expect(f.control.completeControl).toHaveBeenCalledWith({role:'batch',reservationId:UUID,responseBytes:Buffer.byteLength(JSON.stringify(result))});
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
    expect(JSON.stringify(result)).not.toMatch(/reviewer_completed|coverage|callback|secret|token/i);
  });
  it('offers exactly48 batch and8 JST scheduled current slots in a UTC day',async()=>{
    const batch=fixture(),scheduled=fixture('scheduled');
    for(let minute=0;minute<1440;minute++){
      batch.clock.now=scheduled.clock.now=START+minute*60000;
      await batch.ticker.tick();await scheduled.ticker.tick();
    }
    expect(batch.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(48);expect(scheduled.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(8);
    expect(scheduled.control.reserveControl).toHaveBeenCalledTimes(8);
  });
  it.each([299999,300000,1799999])('honors the first-five-minute batch boundary at%dms',async offset=>{
    const f=fixture();f.clock.now+=offset;f.coordinator.deliverCurrentSlot.mockResolvedValue({status:'unsubscribed',slot:new Date(START).toISOString(),retry:false});
    await f.ticker.tick();expect(f.control.reserveControl).toHaveBeenCalledTimes(offset<300000?1:0);
  });
  it('does no off-slot scheduled work and never catches up skipped slots',async()=>{
    const f=fixture('scheduled');f.clock.now=START+3600000;expect(await f.ticker.tick()).toMatchObject({status:'not_due'});
    f.clock.now=START+3*3600000;await f.ticker.tick();expect(f.control.reserveControl).toHaveBeenCalledTimes(1);
    expect(f.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(1);
  });
  it('consumes every current slot once even when unsubscribed or known HTTP rejection could be retryable',async()=>{
    const f=fixture();f.coordinator.deliverCurrentSlot.mockResolvedValue({status:'rejected',slot:new Date(START).toISOString(),event_id:ID,attempt:1,reason:'callback_failed',retry:false});
    await f.ticker.tick();f.clock.now+=30000;expect(await f.ticker.tick()).toMatchObject({status:'skipped',reason:'already_considered'});
    expect(f.control.reserveControl).toHaveBeenCalledTimes(1);expect(f.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(1);
  });
  it('prevents overlap across a later eligible slot without consuming it for catch-up',async()=>{
    const f=fixture(),wait=deferred<ReviewerEventDeliveryReceipt>();f.coordinator.deliverCurrentSlot.mockReturnValueOnce(wait.promise);
    const first=f.ticker.tick();await Promise.resolve();await Promise.resolve();
    f.clock.now+=1800000;expect(await f.ticker.tick()).toMatchObject({status:'skipped',reason:'overlap'});
    expect(f.control.reserveControl).toHaveBeenCalledTimes(1);
    wait.resolve({status:'accepted',slot:new Date(START).toISOString(),event_id:ID,attempt:1,retry:false});await first;
    await f.ticker.tick();expect(f.control.reserveControl).toHaveBeenCalledTimes(2);
  });
  it('rejects invalid and backward clocks before store work',async()=>{
    const f=fixture();await f.ticker.tick();f.clock.now-=1;expect(await f.ticker.tick()).toMatchObject({status:'blocked',reason:'clock_rollback'});
    for(const now of [NaN,Infinity,0,-1,1.5,8640000000000001]){f.clock.now=now;expect(await f.ticker.tick()).toMatchObject({status:'blocked',reason:'clock_invalid'});}
    expect(f.control.reserveControl).toHaveBeenCalledTimes(1);
  });
  it.each([undefined,'not-a-uuid',null,{},UUID+'extra'])('does not deliver after denied or malformed durable admission %#',async ticket=>{
    const f=fixture();f.control.reserveControl.mockResolvedValue(ticket as never);
    const result=await f.ticker.tick();expect(result).toMatchObject({status:'blocked',retry:false});
    expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();expect(f.control.completeControl).not.toHaveBeenCalled();
    await f.ticker.tick();expect(f.control.reserveControl).toHaveBeenCalledTimes(1);
  });
  it('sanitizes thrown admission failure and forbids same-slot replay',async()=>{
    const f=fixture();f.control.reserveControl.mockRejectedValue(new Error('https://private.invalid/?secret=DO_NOT_EXPORT'));
    const result=await f.ticker.tick();expect(result).toMatchObject({status:'blocked',reason:'control_unavailable'});expect(JSON.stringify(result)).not.toContain('DO_NOT_EXPORT');
    await f.ticker.tick();expect(f.control.reserveControl).toHaveBeenCalledTimes(1);expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();
  });
  it('never starts delivery when admission finishes after the current slot window',async()=>{
    const f=fixture();f.control.reserveControl.mockImplementation(async()=>{f.clock.now+=300000;return UUID;});
    const result=await f.ticker.tick();expect(result).toMatchObject({status:'recorded',reason:'slot_expired'});expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();
    expect(f.control.completeControl).toHaveBeenCalledWith({role:'batch',reservationId:UUID,responseBytes:Buffer.byteLength(JSON.stringify(result))});
  });
  it.each(['not_due','unsubscribed','blocked','accepted','rejected','unknown'] as const)('records the safe %s delivery outcome without claiming review completion',async status=>{
    const f=fixture();f.coordinator.deliverCurrentSlot.mockResolvedValue({status,retry:false});
    expect(await f.ticker.tick()).toMatchObject({status:'recorded',delivery:{status,retry:false}});expect(f.control.completeControl).toHaveBeenCalledTimes(1);
  });
  it.each([{status:'accepted',retry:true},{status:'accepted',retry:false,url:'https://private.invalid/secret'},
    {status:'accepted',retry:false,slot:'2026-10-05T00:30:00.000Z'},{status:'accepted',retry:false,event_id:'arbitrary'},
    {status:'accepted',retry:false,attempt:4},{status:'accepted',retry:false,body_bytes:1025},
    {status:'accepted',retry:false,response_bytes:Infinity},{status:'complete',retry:false}])('sanitizes malformed or cross-slot delivery receipt %# before exact accounting',async receipt=>{
    const f=fixture();f.coordinator.deliverCurrentSlot.mockResolvedValue(receipt as never);
    const result=await f.ticker.tick();expect(result).toMatchObject({status:'unknown',reason:'receipt_invalid',retry:false});
    expect(JSON.stringify(result)).not.toContain('private.invalid');expect(result).not.toHaveProperty('delivery');
    expect(f.control.completeControl).toHaveBeenCalledWith({role:'batch',reservationId:UUID,responseBytes:Buffer.byteLength(JSON.stringify(result))});
  });
  it('refuses accessor and symbol delivery fields without invoking them',async()=>{
    const f=fixture(),getter=vi.fn(()=>{throw new Error('private');});const receipt:ReviewerEventDeliveryReceipt={status:'accepted',retry:false};Object.defineProperty(receipt,'url',{get:getter});
    f.coordinator.deliverCurrentSlot.mockResolvedValue(receipt);expect(await f.ticker.tick()).toMatchObject({reason:'receipt_invalid'});expect(getter).not.toHaveBeenCalled();
    const g=fixture();g.coordinator.deliverCurrentSlot.mockResolvedValue({status:'accepted',retry:false,[Symbol('private')]:1});expect(await g.ticker.tick()).toMatchObject({reason:'receipt_invalid'});
  });
  it('refuses hidden delivery fields so the charged receipt cannot silently lose required keys',async()=>{
    const f=fixture(),hiddenStatus={retry:false};Object.defineProperty(hiddenStatus,'status',{value:'accepted',enumerable:false});
    f.coordinator.deliverCurrentSlot.mockResolvedValue(hiddenStatus as never);expect(await f.ticker.tick()).toMatchObject({status:'unknown',reason:'receipt_invalid'});
    const g=fixture(),hiddenExtra={status:'accepted',retry:false};Object.defineProperty(hiddenExtra,'url',{value:'private',enumerable:false});
    g.coordinator.deliverCurrentSlot.mockResolvedValue(hiddenExtra as never);expect(await g.ticker.tick()).toMatchObject({status:'unknown',reason:'receipt_invalid'});
  });
  it('does not repeat coordinator work after thrown delivery or ambiguous outcome',async()=>{
    const f=fixture();f.coordinator.deliverCurrentSlot.mockRejectedValue(new Error('raw private callback body'));
    const result=await f.ticker.tick();expect(result).toMatchObject({status:'unknown',reason:'delivery_unknown'});expect(JSON.stringify(result)).not.toContain('raw private');
    await f.ticker.tick();expect(f.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(1);expect(f.control.completeControl).toHaveBeenCalledTimes(1);
  });
  it.each([false,'true',null])('reports uncertain accounting for non-true completion %# and preserves no replay',async completion=>{
    const f=fixture();f.control.completeControl.mockResolvedValue(completion as never);
    expect(await f.ticker.tick()).toMatchObject({status:'unknown',reason:'accounting_unknown',retry:false});await f.ticker.tick();
    expect(f.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(1);expect(f.control.completeControl).toHaveBeenCalledTimes(1);
  });
  it('sanitizes completion errors while retaining the known delivery outcome',async()=>{
    const f=fixture();f.control.completeControl.mockRejectedValue(new Error('private SQL or secret'));
    const result=await f.ticker.tick();expect(result).toMatchObject({status:'unknown',reason:'accounting_unknown',delivery:{status:'accepted'}});expect(JSON.stringify(result)).not.toContain('private SQL');
  });
  it('bounds admission acknowledgement while preventing late admission from dispatching',async()=>{
    vi.useFakeTimers();const f=fixture(),wait=deferred<string|undefined>();f.control.reserveControl.mockReturnValue(wait.promise);
    const running=f.ticker.tick();await vi.advanceTimersByTimeAsync(5000);
    expect(await running).toMatchObject({status:'blocked',reason:'control_unavailable'});expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();
    wait.resolve(UUID);await vi.advanceTimersByTimeAsync(0);expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();
  });
  it('bounds delivery acknowledgement but tracks real underlying work for shutdown and overlap',async()=>{
    vi.useFakeTimers();const f=fixture(),wait=deferred<ReviewerEventDeliveryReceipt>();f.coordinator.deliverCurrentSlot.mockReturnValue(wait.promise);
    const running=f.ticker.tick();await vi.advanceTimersByTimeAsync(45000);
    expect(await running).toMatchObject({status:'unknown',reason:'delivery_unknown'});
    f.clock.now+=1800000;expect(await f.ticker.tick()).toMatchObject({reason:'overlap'});
    let drained=false;const closing=f.ticker.close().then(()=>{drained=true;});await vi.advanceTimersByTimeAsync(1000);expect(drained).toBe(false);
    wait.resolve({status:'accepted',retry:false});await closing;expect(drained).toBe(true);expect(f.coordinator.deliverCurrentSlot).toHaveBeenCalledTimes(1);
  });
  it('bounds accounting acknowledgement and keeps pessimistic reservation after a lost receipt',async()=>{
    vi.useFakeTimers();const f=fixture(),wait=deferred<boolean>();f.control.completeControl.mockReturnValue(wait.promise);
    const running=f.ticker.tick();await vi.advanceTimersByTimeAsync(5000);expect(await running).toMatchObject({status:'unknown',reason:'accounting_unknown'});
    expect(f.control.completeControl).toHaveBeenCalledTimes(1);wait.resolve(true);await f.ticker.close();
  });
  it('closes immediately to new work, waits pending admission, and charges a stopped slot without delivery',async()=>{
    const f=fixture(),wait=deferred<string|undefined>();f.control.reserveControl.mockReturnValue(wait.promise);
    const running=f.ticker.tick();let drained=false;const closing=f.ticker.close().then(()=>{drained=true;});await Promise.resolve();expect(drained).toBe(false);
    expect(await f.ticker.tick()).toMatchObject({status:'skipped',reason:'closed'});wait.resolve(UUID);
    expect(await running).toMatchObject({status:'recorded',reason:'closed'});await closing;expect(drained).toBe(true);
    expect(f.coordinator.deliverCurrentSlot).not.toHaveBeenCalled();expect(f.control.completeControl).toHaveBeenCalledTimes(1);
  });
  it('rejects an un-drained shutdown finitely without treating it as success',async()=>{
    vi.useFakeTimers();const f=fixture(),wait=deferred<string|undefined>();f.control.reserveControl.mockReturnValue(wait.promise);
    const running=f.ticker.tick();const closing=f.ticker.close();const rejected=expect(closing).rejects.toThrow('Reviewer event ticker drain incomplete');
    await vi.advanceTimersByTimeAsync(55000);await rejected;await running;expect(await f.ticker.tick()).toMatchObject({reason:'closed'});
    wait.resolve(UUID);await vi.advanceTimersByTimeAsync(0);await f.ticker.close();
  });
});
