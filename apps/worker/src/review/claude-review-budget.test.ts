import {expect,it,vi} from 'vitest';
import {createRemoteD1} from '@tsukimi/db/d1/remote';

const path='./'+'claude-review-budget';
const implementation:Record<string,any>=await import(/* @vite-ignore */ path).catch(()=>({}));
const uuid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const authority={workerId:uuid(1),generation:'a'.repeat(32),sourceHash:'b'.repeat(64)};
const usage={input_tokens:8000,cache_creation_input_tokens:512,cache_read_input_tokens:1000,output_tokens:600,cache_creation:{ephemeral_5m_input_tokens:512,ephemeral_1h_input_tokens:0}};

it('keeps an immutable original transport failure in budget status without accepting arbitrary errors or retrying',async()=>{
 let calls=0,requestId:string|undefined;
 const binding=createRemoteD1({url:'https://staging.vspodex.app/api/internal/d1',namespace:'local-test',secret:'a'.repeat(64),fetch:async(_url,init)=>{calls++;requestId=new Headers(init?.headers).get('x-d1-request-id')!;return new Response('private-secret-value',{status:403});}});
 const store=implementation.createClaudeReviewBudget(binding,{enabled:true,authority});
 expect(await store.beginRun({runId:uuid(2),role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:Date.now()+240000,sourceHash:authority.sourceHash})).toEqual({status:'unknown'});
 await store.whenIdle();const detail=store.status().lastFailure;
 expect(detail).toEqual({operation:'begin',stage:'http',httpStatus:403,requestId,code:null});
 expect(Object.isFrozen(detail)).toBe(true);expect(calls).toBe(1);expect(JSON.stringify(detail)).not.toContain('private-secret-value');
 await store.close();expect(calls).toBe(1);
 const bad=implementation.createClaudeReviewBudget({prepare:()=>({bind:()=>({})}),batch:async()=>{throw Error('private-secret-value');}},{enabled:true,authority});
 await bad.beginRun({runId:uuid(3),role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:Date.now()+240000,sourceHash:authority.sourceHash});
 expect(bad.status().lastFailure).toEqual({operation:'begin',stage:'unknown',httpStatus:null,requestId:null,code:null});await bad.close();
});

it('exports durable budget construction and an independent integer usage calculator',()=>{
 expect(typeof implementation.createClaudeReviewBudget).toBe('function');
 expect(typeof implementation.claudeUsageMicroUsd).toBe('function');
});
it('charges returned input/cache/image-inclusive usage once with conservative integer rounding',()=>{
 expect(implementation.claudeUsageMicroUsd(usage)).toBe(23380);
 expect(implementation.claudeUsageMicroUsd({input_tokens:0,cache_creation_input_tokens:1,cache_read_input_tokens:1,output_tokens:0,cache_creation:{ephemeral_5m_input_tokens:1,ephemeral_1h_input_tokens:0}})).toBe(3);
 expect(implementation.claudeUsageMicroUsd({input_tokens:0,cache_creation_input_tokens:1000000,cache_read_input_tokens:0,output_tokens:4096,cache_creation:{ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:1000000}})).toBe(4040960);
});
it('refuses incomplete, inconsistent, unsafe, accessor or excessive provider usage without reading getters',()=>{
 let reads=0;const accessor={...usage};Object.defineProperty(accessor,'input_tokens',{enumerable:true,get(){reads++;return 1;}});
 for(const value of[accessor,{...usage,input_tokens:-1},{...usage,input_tokens:1.5},{...usage,input_tokens:Infinity},{...usage,output_tokens:4097},{...usage,input_tokens:1000000},{...usage,cache_creation_input_tokens:513},{...usage,cache_creation:undefined},{...usage,extra:1}])expect(implementation.claudeUsageMicroUsd(value)).toBeUndefined();
 expect(reads).toBe(0);
});
it('default OFF and malformed own-data input invoke no database callbacks',async()=>{
 const binding={prepare:vi.fn(),batch:vi.fn()},store=implementation.createClaudeReviewBudget(binding,{authority});
 expect(await store.beginRun({runId:uuid(2),role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:Date.now()+240000,sourceHash:authority.sourceHash})).toEqual({status:'denied'});
 expect(await store.reserve({})).toEqual({status:'denied'});
 expect(binding.prepare).not.toHaveBeenCalled();expect(binding.batch).not.toHaveBeenCalled();await store.close();
});
it('construction rejects unsafe or incomplete trusted authority and truthy enable flags',()=>{
 const binding={prepare:vi.fn(),batch:vi.fn()};
 for(const options of[{authority:{...authority,generation:'bad'}},{authority:{...authority,workerId:'bad'}},{authority:{...authority,sourceHash:'bad'}},{authority,enabled:'on'},{authority,acknowledgmentMs:5001}])expect(()=>implementation.createClaudeReviewBudget(binding,options)).toThrow(/configuration/);
 expect(binding.prepare).not.toHaveBeenCalled();expect(binding.batch).not.toHaveBeenCalled();
});

it('rejects arbitrary authority selectors before any SQL can choose a run table',()=>{
 const binding={prepare:vi.fn(),batch:vi.fn()};expect(()=>implementation.createClaudeReviewBudget(binding,{authority,authorityKind:'untrusted_table'})).toThrow();expect(binding.prepare).not.toHaveBeenCalled();expect(binding.batch).not.toHaveBeenCalled();
});

it('distinguishes local ACK expiry from invalid receipt without releasing an unresolved original',async()=>{
 vi.useFakeTimers();try{
  let finish:any;const actual=new Promise(resolve=>{finish=resolve;}),batch=vi.fn(()=>actual);
  const store=implementation.createClaudeReviewBudget({prepare:()=>({bind:()=>({})}),batch},{enabled:true,authority,acknowledgmentMs:5});
  const begun=store.beginRun({runId:uuid(2),role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:Date.now()+240000,sourceHash:authority.sourceHash});
  await vi.advanceTimersByTimeAsync(5);expect(await begun).toEqual({status:'unknown'});
  expect(store.status()).toMatchObject({pending:1,lastFailure:{operation:'begin',stage:'acknowledgment',httpStatus:null,requestId:null,code:null}});
  finish([]);await store.whenIdle();expect(batch).toHaveBeenCalledOnce();await store.close();
  const invalid=implementation.createClaudeReviewBudget({prepare:()=>({bind:()=>({})}),batch:async()=>[{private:'secret'}]},{enabled:true,authority});
  expect(await invalid.beginRun({runId:uuid(3),role:'batch',trigger:'immediate',slotMs:null,runExpiresAt:Date.now()+240000,sourceHash:authority.sourceHash})).toEqual({status:'unknown'});
  expect(invalid.status().lastFailure).toEqual({operation:'begin',stage:'receipt',httpStatus:null,requestId:null,code:null});await invalid.close();
 }finally{vi.useRealTimers();}
});
