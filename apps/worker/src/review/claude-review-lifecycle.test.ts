import {describe,it,expect,vi} from 'vitest';
import {createClaudeReviewLifecycle} from './claude-review-lifecycle';

const options={authority:{workerId:'00000000-0000-4000-8000-000000000001',generation:'a'.repeat(32),sourceHash:'b'.repeat(64)},identity:{snapshotId:'fixture',catalogHash:'c'.repeat(64)}};
const original={logicalRunId:'00000000-0000-4000-8000-000000000100',runId:'00000000-0000-4000-8000-000000000101',ownerId:'00000000-0000-4000-8000-000000000102',deadlineMs:Date.now()+240000};
const result=(wire:string)=>[{success:true,results:[]},{success:true,results:[]},{success:true,results:[{wire}]},{success:true,results:[]}];
const fake=(batch:()=>Promise<unknown>)=>{let calls=0;return {calls:()=>calls,binding:{prepare(){calls++;const statement={bind:()=>statement};return statement;},batch(){calls++;return batch();}}};};

describe('private Claude lifecycle v0',()=>{
 it('default OFF has no D1 statements or work and closes without I/O',async()=>{
  const f=fake(async()=>{throw Error('unexpected D1');});const store=createClaudeReviewLifecycle(f.binding as never,options);
  expect(await store.peekWork()).toBe(false);expect(await store.claim(original)).toEqual({status:'denied'});expect(await store.evidence(original,{streamId:original.runId})).toEqual({status:'denied'});expect(await store.lookupIdentities(original,{streamId:original.runId,name:'Host'})).toEqual({status:'denied'});expect(await store.recordCase(original,{})).toEqual({status:'denied'});expect(await store.finish(original,{outcome:'unknown'})).toEqual({status:'denied'});await store.close();expect(f.calls()).toBe(0);
 });
 it('strict original and fixed selectors reject accessors and arbitrary input without any D1',async()=>{
  const f=fake(async()=>{throw Error('unexpected D1');}),s=createClaudeReviewLifecycle(f.binding as never,{...options,enabled:true});let getter=0;const hostile={get streamId(){getter++;return original.runId;}};
  expect(await s.claim({...original,role:'scheduled'})).toEqual({status:'denied'});expect(await s.evidence(original,hostile)).toEqual({status:'denied'});expect(await s.evidence(original,{streamId:original.runId,uri:'file:///private'})).toEqual({status:'denied'});expect(await s.lookupIdentities(original,{streamId:original.runId,name:'x'.repeat(101)})).toEqual({status:'denied'});expect(await s.recordCase(original,{streamId:original.runId,phase:'scheduled',hostRevision:'d'.repeat(32),outcome:'complete',reason:'x',report:'[]'})).toEqual({status:'denied'});expect(getter).toBe(0);expect(f.calls()).toBe(0);await s.close();
 });
 it('lost acknowledgment retains the original actual promise through bounded close and cannot replay',async()=>{
  vi.useFakeTimers();let release!:(value:unknown)=>void;try{const held=new Promise(resolve=>{release=resolve;}),f=fake(()=>held),s=createClaudeReviewLifecycle(f.binding as never,{...options,enabled:true,acknowledgmentMs:5,drainMs:5});const read=s.peekWork(),rejection=expect(read).rejects.toThrow('lifecycle_peek_unknown');await vi.advanceTimersByTimeAsync(5);await rejection;expect(s.status()).toMatchObject({pending:1,inhibited:true});const calls=f.calls();expect(await s.claim(original)).toEqual({status:'denied'});expect(await s.finish(original,{outcome:'known'})).toEqual({status:'unknown'});expect(f.calls()).toBe(calls);const close=s.close(),incomplete=expect(close).rejects.toThrow('lifecycle_drain_incomplete');await vi.advanceTimersByTimeAsync(5);await incomplete;expect(s.status()).toMatchObject({closed:true,pending:1});release(result('{"work":true}'));await Promise.resolve();await s.drain();expect(s.status().pending).toBe(0);expect(f.calls()).toBe(calls);}finally{vi.useRealTimers();}
 });
 it('a successful native reply after the original wall acknowledgment boundary stays unknown',async()=>{
  const wall=vi.spyOn(Date,'now');let current=100000;wall.mockImplementation(()=>current);try{const f=fake(async()=>{current+=5000;return result('{"work":true}');}),s=createClaudeReviewLifecycle(f.binding as never,{...options,enabled:true});await expect(s.peekWork()).rejects.toThrow('lifecycle_peek_unknown');expect(s.status()).toMatchObject({pending:0,inhibited:true});await s.close();}finally{wall.mockRestore();}
 });
});

describe('immutable original scope receipt',()=>{
 it('freezes every exact original phase tuple and refuses duplicate native scope records',async()=>{
  const record={stream_id:'00000000-0000-4000-8000-000000000010',phase:'scheduled',host_revision:'d'.repeat(32),reason:'first_observed',phase_advanced:false};
  const claimed={status:'claimed',runId:original.runId,ownerId:original.ownerId,leaseUntil:original.deadlineMs,records:[record]};
  const f=fake(async()=>result(JSON.stringify(claimed))),s=createClaudeReviewLifecycle(f.binding as never,{...options,enabled:true});const receipt=await s.claim(original);expect(receipt.status).toBe('claimed');if(receipt.status==='claimed'){expect(Object.isFrozen(receipt.records)).toBe(true);expect(Object.isFrozen(receipt.records[0])).toBe(true);}await s.close();
  const duplicate=fake(async()=>result(JSON.stringify({...claimed,records:[record,record]}))),other=createClaudeReviewLifecycle(duplicate.binding as never,{...options,enabled:true});expect(await other.claim(original)).toEqual({status:'unknown'});const prior=duplicate.calls();expect(await other.claim(original)).toEqual({status:'denied'});expect(duplicate.calls()).toBe(prior);await other.close();
 });
});

describe('host accounting receipts and phase metadata',()=>{
 it('malformed or contradictory known accounting ACKs become sticky unknown without replay',async()=>{
  const input={streamId:original.runId,phase:'live',hostRevision:'d'.repeat(32),outcome:'pending',reason:'insufficient_evidence',report:'{"complete":false}'};
  for(const receipt of[
   {status:'recorded',outcome:'complete',nextEligibleMs:null,sourceChanged:false,phaseAdvanced:false},
   {status:'recorded',outcome:'pending',nextEligibleMs:1,sourceChanged:1,phaseAdvanced:false},
   {status:'recorded',outcome:'missed',nextEligibleMs:null,sourceChanged:true,phaseAdvanced:true},
   {status:'recorded',outcome:'pending',nextEligibleMs:1,sourceChanged:false,phaseAdvanced:false,extra:'unbound'},
  ]){const f=fake(async()=>result(JSON.stringify(receipt))),s=createClaudeReviewLifecycle(f.binding as never,{...options,enabled:true});expect(await s.recordCase(original,input)).toEqual({status:'unknown'});expect(s.status().inhibited).toBe(true);const calls=f.calls();expect(await s.recordCase(original,input)).toEqual({status:'denied'});expect(f.calls()).toBe(calls);await s.close();}
 });
 it('an impossible advanced live phase cannot become a trusted claimed scope',async()=>{
  const f=fake(async()=>result(JSON.stringify({status:'claimed',runId:original.runId,ownerId:original.ownerId,leaseUntil:original.deadlineMs,records:[{stream_id:original.runId,phase:'live',host_revision:'d'.repeat(32),reason:'diagnostic_only',phase_advanced:true}]}))),s=createClaudeReviewLifecycle(f.binding as never,{...options,enabled:true});expect(await s.claim(original)).toEqual({status:'unknown'});expect(s.status().inhibited).toBe(true);await s.close();
 });
});
