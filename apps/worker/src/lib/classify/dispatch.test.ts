import { describe, expect, it, vi } from 'vitest';
import { createClassifierDispatch } from './dispatch';
const deferred = () => { let resolve!: (value: {picked:number}) => void;
  const promise = new Promise<{picked:number}>(done=>{resolve=done;}); return {promise,resolve}; };
describe('classifier empty-result dispatch',()=>{
 it('backs an empty queue off to five minutes without creating a timer',async()=>{
  let now=12*3600_000; const lane=createClassifierDispatch(()=>now); const work=vi.fn(async()=>({picked:0}));
  for(const delay of [60_000,120_000,240_000,300_000,300_000]) {
   await lane.dispatch(work,vi.fn()); expect(lane.snapshot().nextEligibleAt).toBe(now+delay);
   now+=delay-1; expect(lane.dispatch(work,vi.fn())).toBeUndefined(); now+=1;
  }
  expect(work).toHaveBeenCalledTimes(5); expect(lane.snapshot().emptyResults).toBe(5);
 });
 it('committed changes wake the lane and an in-flight empty result cannot lose that wakeup',async()=>{
  const lane=createClassifierDispatch(()=>1000); const hold=deferred(); const work=vi.fn(()=>hold.promise);
  const active=lane.dispatch(work,vi.fn()); lane.wake();
  expect(lane.dispatch(work,vi.fn())).toBeUndefined();
  hold.resolve({picked:0}); await active;
  expect(lane.snapshot()).toMatchObject({running:false,nextEligibleAt:0,emptyStreak:0});
  const next=vi.fn(async()=>({picked:1})); await lane.dispatch(next,vi.fn()); expect(next).toHaveBeenCalledOnce();
 });
 it('nonempty results restore normal dispatch and snapshots cannot mutate ownership',async()=>{
  let now=1000; const lane=createClassifierDispatch(()=>now);
  await lane.dispatch(async()=>({picked:0}),vi.fn()); now+=60_000;
  await lane.dispatch(async()=>({picked:3}),vi.fn());
  expect(lane.snapshot().nextEligibleAt).toBe(0);
  lane.snapshot().running=true;
  const work=vi.fn(async()=>({picked:1})); await lane.dispatch(work,vi.fn()); expect(work).toHaveBeenCalledOnce();
 });
 it('errors wait thirty seconds and release ownership without eager retry',async()=>{
  let now=1000;const lane=createClassifierDispatch(()=>now);const failed=vi.fn();
  await lane.dispatch(async()=>{throw Error('offline');},failed);
  expect(failed).toHaveBeenCalledOnce();expect(lane.snapshot()).toMatchObject({running:false,nextEligibleAt:31000,errors:1});
  expect(lane.dispatch(async()=>({picked:1}),failed)).toBeUndefined();
  now=31000;await lane.dispatch(async()=>({picked:1}),failed);expect(lane.snapshot().started).toBe(2);
 });
 it('reconciles at the UTC backlog reset instead of sleeping into the new day',async()=>{
  let now=86400_000-1000;const lane=createClassifierDispatch(()=>now);
  await lane.dispatch(async()=>({picked:0}),vi.fn());expect(lane.snapshot().nextEligibleAt).toBe(86400_000);
  now=86400_000;await lane.dispatch(async()=>({picked:1}),vi.fn());expect(lane.snapshot().started).toBe(2);
 });
 it("does not reinstall yesterday's empty backoff when discovery completes after UTC reset",async()=>{
  let now=86400_000-1000; const lane=createClassifierDispatch(()=>now);const hold=deferred();
  const active=lane.dispatch(()=>hold.promise,vi.fn()); now=86400_000+1000;
  hold.resolve({picked:0});await active;
  const work=vi.fn(async()=>({picked:1}));await lane.dispatch(work,vi.fn());expect(work).toHaveBeenCalledOnce();
 });
 it.each([true,false])('preserves a visible commit when its sibling rejects (commit first: %s)',async commitFirst=>{
  const lane=createClassifierDispatch(()=>1000);
  await lane.dispatch(async()=>({picked:0}),vi.fn());
  let commit!: (value:{visible:boolean})=>void, fail!:(error:Error)=>void;
  const committed=lane.observeCommittedPoll(new Promise<{visible:boolean}>(r=>{commit=r;}));
  const rejected=lane.observeCommittedPoll(new Promise<{visible:boolean}>((_,r)=>{fail=r;}));
  const batch=Promise.all([committed,rejected]).catch(()=>{});
  if(commitFirst){commit({visible:true});await committed;fail(Error('sibling BEGIN failed'));}
  else {fail(Error('sibling BEGIN failed'));await batch;commit({visible:true});await committed;}
  await batch;
  const work=vi.fn(async()=>({picked:1}));await lane.dispatch(work,vi.fn());expect(work).toHaveBeenCalledOnce();
  expect(lane.snapshot().wakeups).toBe(1);
  await lane.observeCommittedPoll(Promise.resolve({visible:false}));expect(lane.snapshot().wakeups).toBe(1);
 });
 it('tracks classified counts, skipped streams, and consecutive failure streaks across ticks',async()=>{
  let now=10_000; const lane=createClassifierDispatch(()=>now);
  const iso=(ms:number)=>new Date(ms).toISOString();
  expect(lane.snapshot()).toMatchObject({
    classified:0, streamsSkipped:0, consecutiveFailedTicks:0, deferredTicks:0, lastClassifiedAt:null, lastFailureAt:null,
  });
  // Every picked stream failed on its own (5xx after retries, bad answer, write failure): a failed tick.
  await lane.dispatch(async()=>({picked:5,classified:0,skipped:5,deferred:0,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({
    started:1, classified:0, streamsSkipped:5, consecutiveFailedTicks:1, deferredTicks:0, lastClassifiedAt:null, lastFailureAt:iso(10_000),
  });
  // Empty intermediate tick (all streams in cooldown) must NOT erase the active failure streak.
  now=20_000;
  await lane.dispatch(async()=>({picked:0,classified:0,skipped:0,deferred:0,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({
    started:2, emptyResults:1, consecutiveFailedTicks:1, lastFailureAt:iso(10_000),
  });
  // Thrown tick error increments both errors and consecutiveFailedTicks.
  now=90_000;
  await lane.dispatch(async()=>{throw Error('boom');},vi.fn());
  expect(lane.snapshot()).toMatchObject({
    started:3, errors:1, consecutiveFailedTicks:2, lastFailureAt:iso(90_000),
  });
  // Partial success clears the consecutive failure streak and records lastClassifiedAt while keeping cumulative skip count.
  now=130_000;
  await lane.dispatch(async()=>({picked:4,classified:3,skipped:1,deferred:0,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({
    started:4, classified:3, streamsSkipped:6, consecutiveFailedTicks:0, lastClassifiedAt:iso(130_000), lastFailureAt:iso(90_000),
  });
 });
 it('counts a deferred batch apart from failures and leaves the streak where it was',async()=>{
  let now=10_000; const lane=createClassifierDispatch(()=>now);
  const iso=(ms:number)=>new Date(ms).toISOString();
  await lane.dispatch(async()=>({picked:2,classified:0,skipped:2,deferred:0,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({consecutiveFailedTicks:1,deferredTicks:0,lastFailureAt:iso(10_000)});
  // Our request ledger's daily cap, or every model exhausted for the Pacific day: an expected deferral.
  now=40_000;
  await lane.dispatch(async()=>({picked:5,classified:0,skipped:5,deferred:5,deferredByFailure:0,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({consecutiveFailedTicks:1,deferredTicks:1,streamsSkipped:7,lastFailureAt:iso(10_000)});
  // Models paused by a 402 / low-credit account failure: the batch is deferred, but it is a failure.
  now=55_000;
  await lane.dispatch(async()=>({picked:5,classified:0,skipped:5,deferred:0,deferredByFailure:5,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({consecutiveFailedTicks:2,deferredTicks:1,lastFailureAt:iso(55_000)});
  // A safety refusal is a verdict on that stream (durably blocked), not a classifier failure or a deferral.
  now=70_000;
  await lane.dispatch(async()=>({picked:1,classified:0,skipped:1,deferred:0,blocked:1}),vi.fn());
  expect(lane.snapshot()).toMatchObject({consecutiveFailedTicks:2,deferredTicks:1,lastFailureAt:iso(55_000)});
  // One stream's own failure before the batch deferral still makes it a failed tick.
  now=100_000;
  await lane.dispatch(async()=>({picked:5,classified:0,skipped:5,deferred:4,blocked:0}),vi.fn());
  expect(lane.snapshot()).toMatchObject({consecutiveFailedTicks:3,deferredTicks:1,lastFailureAt:iso(100_000)});
  // A result without the breakdown (older callers) treats every skipped stream as a failure.
  now=130_000;
  await lane.dispatch(async()=>({picked:1,classified:0,skipped:1}),vi.fn());
  expect(lane.snapshot()).toMatchObject({consecutiveFailedTicks:4,deferredTicks:1});
 });

});
