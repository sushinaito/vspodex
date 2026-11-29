import {expect,it,vi} from 'vitest';
import {createCorrectionDispatch} from './correction-dispatch';

const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'correction-binding').catch(()=>({}));
const deferred=()=>{let resolve!:(v:any)=>void,reject!:(e:unknown)=>void;const promise=new Promise<any>((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};};
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const correction={stream_id:'00000000-0000-4000-8000-000000000001',host_revision:'a'.repeat(32),raw_name:'Guest',expected:null,value:{matched_channel_id:'00000000-0000-4000-8000-000000000002',external_streamer_id:null,review_status:'approved'},reason:'Verified original evidence'};

function fixture() {
  const statements:any[]=[],executions:any[]=[],prepares:any[]=[],batches:any[]=[];
  let execute:(kind:string,args:unknown[],statement:any)=>unknown=()=>Promise.resolve({success:true,results:[]}),batchResult:unknown=Promise.resolve([]);
  const statement=(args:unknown[])=>{
    const raw:any={args,bind(...values:unknown[]){expect(this).toBe(raw);return statement(values);}};
    for(const name of['all','run','first','raw'])raw[name]=function(...values:unknown[]){expect(this).toBe(raw);executions.push({name,values,raw});return execute(name,values,raw);};
    statements.push(raw);return raw;
  };
  const db={prepare(...args:unknown[]){expect(this).toBe(db);prepares.push(args);return statement(args);},batch(...args:unknown[]){expect(this).toBe(db);batches.push(args);return batchResult;}};
  return{db,statements,executions,prepares,batches,setExecute:(fn:typeof execute)=>execute=fn,setBatch:(value:unknown)=>batchResult=value};
}

it('is import-inert; prepare and bind preserve native synchronous ownership without database execution',async()=>{
 const f=fixture(),tracked=implementation.createTrackedCorrectionBinding(f.db);expect(tracked.status()).toEqual({pending:0});expect(f.prepares).toEqual([]);expect(f.batches).toEqual([]);
 const option={trusted:true},args={unchanged:true},prepared=tracked.binding.prepare('SELECT ?',option),bound=prepared.bind(args,17);
 expect(f.prepares[0]).toEqual(['SELECT ?',option]);expect(f.prepares[0][1]).toBe(option);expect(f.statements[1].args[0]).toBe(args);expect(bound).not.toBe(f.statements[1]);expect(f.executions).toEqual([]);expect(tracked.status().pending).toBe(0);await tracked.whenIdle();
});

it('preserves prepared execution this, arguments, options and result identity for every native method',async()=>{
 const f=fixture(),tracked=implementation.createTrackedCorrectionBinding(f.db),s=tracked.binding.prepare('SELECT ?').bind(1),value={success:true,results:[{id:1}]};f.setExecute(()=>Promise.resolve(value));
 const options={columnNames:true};for(const [name,args]of [['all',[]],['run',[]],['first',['id']],['raw',[options]]]as const){const result=s[name](...args);expect(tracked.status().pending).toBe(1);expect(await result).toBe(value);expect(f.executions.at(-1).raw).toBe(f.statements[1]);expect(f.executions.at(-1).values).toEqual(args);if(name==='raw')expect(f.executions.at(-1).values[0]).toBe(options);expect(tracked.status().pending).toBe(0);}await tracked.whenIdle();
});

it('batch snapshots its array, unwraps original statements and forwards options/result once',async()=>{
 const f=fixture(),tracked=implementation.createTrackedCorrectionBinding(f.db),a=tracked.binding.prepare('SELECT 1'),b=tracked.binding.prepare('SELECT 2').bind('x'),held=deferred(),options={trusted:true};f.setBatch(held.promise);
 const source=[a,b],original=tracked.binding.batch(source,options);source.pop();expect(f.batches).toHaveLength(1);expect(f.batches[0][0]).toEqual([f.statements[0],f.statements[2]]);expect(f.batches[0][0]).not.toBe(source);expect(f.batches[0][1]).toBe(options);expect(tracked.status().pending).toBe(1);
 const result=[{success:true,results:[{id:1}]}];held.resolve(result);expect(await original).toBe(result);expect(tracked.status().pending).toBe(0);await tracked.whenIdle();expect(f.batches).toHaveLength(1);
});

it('foreign statements and unbounded configuration fail before database dispatch',()=>{
 const f=fixture(),tracked=implementation.createTrackedCorrectionBinding(f.db),other=implementation.createTrackedCorrectionBinding(f.db);for(const input of[[{}],[other.binding.prepare('SELECT 1')]])expect(()=>tracked.binding.batch(input)).toThrow('correction_binding_statement_invalid');expect(f.batches).toEqual([]);
 for(const drainMs of[0,55001,NaN,1.5])expect(()=>implementation.createTrackedCorrectionBinding(f.db,{drainMs})).toThrow('Invalid tracked correction binding');
});

it('public timeout and bounded drain leave the original physical promise retained; no replay occurs',async()=>{
 const f=fixture(),held=deferred(),tracked=implementation.createTrackedCorrectionBinding(f.db,{drainMs:8});f.setBatch(held.promise);const original=tracked.binding.batch([tracked.binding.prepare('UPDATE original')]);
 expect(await Promise.race([original,pause(2).then(()=>'public timeout')])).toBe('public timeout');expect(tracked.status().pending).toBe(1);await expect(tracked.whenIdle()).rejects.toThrow('correction_binding_drain_unknown');expect(tracked.status().pending).toBe(1);expect(f.batches).toHaveLength(1);
 held.resolve({success:true});expect(await original).toEqual({success:true});await tracked.whenIdle();expect(tracked.status().pending).toBe(0);expect(f.batches).toHaveLength(1);
});

it('returns the original failure and tracks statement rejection until local settlement',async()=>{
 const f=fixture(),held=deferred(),tracked=implementation.createTrackedCorrectionBinding(f.db),failure=Error('original failure');f.setExecute(()=>held.promise);const original=tracked.binding.prepare('SELECT 1').all();expect(tracked.status().pending).toBe(1);held.reject(failure);await expect(original).rejects.toBe(failure);await tracked.whenIdle();expect(tracked.status().pending).toBe(0);expect(f.executions).toHaveLength(1);
 f.setExecute(()=>{throw failure;});expect(()=>tracked.binding.prepare('SELECT 1').run()).toThrow(failure);expect(tracked.status().pending).toBe(0);
});

it('raw terminal settlement never clears the shared dispatcher unknown write/close inhibit',async()=>{
 const f=fixture(),held=deferred(),tracked=implementation.createTrackedCorrectionBinding(f.db,{drainMs:8});f.setBatch(held.promise);
 const store={call:vi.fn(async()=>{await Promise.race([tracked.binding.batch([tracked.binding.prepare('UPDATE original')]),pause(2).then(()=>{throw Error('public timeout');})]);return{status:'applied',changed:1};}),whenIdle:tracked.whenIdle,status:tracked.status,close:vi.fn(async()=>{})};
 const dispatch=createCorrectionDispatch(store,{drainMs:20});await expect(dispatch.call('review_collaborator',correction)).rejects.toThrow('writer_unknown; verify current state');expect(tracked.status().pending).toBe(1);expect(dispatch.status()).toMatchObject({busy:true,pending:1});await expect(dispatch.call('review_snapshot',{stream_id:correction.stream_id})).rejects.toThrow('writer_busy; defer');await expect(dispatch.call('review_collaborator',correction)).rejects.toThrow();await expect(dispatch.close()).rejects.toThrow('correction_dispatch_unknown');expect(store.close).not.toHaveBeenCalled();held.resolve([{success:true}]);await tracked.whenIdle();expect(tracked.status().pending).toBe(0);expect(dispatch.status().inhibited).toBe(true);await expect(dispatch.whenIdle()).rejects.toThrow('correction_dispatch_unknown');expect(f.batches).toHaveLength(1);
});

// Deadline fence (Oct 11 review of #1485): elapsed time alone never proves that
// an abandoned request cannot still commit, because D1 may queue it. A fenced
// batch carries its deadline as its LAST statement; the D1 trigger behind it
// aborts the whole transaction once the deadline has passed, so a late batch
// rolls back instead of landing after recovery has reopened writes.
// Round 3: the fence also names the process that owns the corrections writer;
// once a newer process claims it, this one's batches roll back too.
const FENCE_SQL='INSERT INTO app_correction_fence(deadline_ms,owner) VALUES(?1,?2)';
const OWNER='0b0e0f4c-5d1a-4c2b-9a8e-7f6d5c4b3a21';
const fenced=(f:ReturnType<typeof fixture>,now=()=>1_000_000)=>implementation.createTrackedCorrectionBinding(f.db,{fence:{windowMs:40_000,owner:OWNER,now}});
it('a fenced batch ends with its deadline and owner statement, which the caller never sees',async()=>{
 expect(implementation.CORRECTION_FENCE_SQL).toBe(FENCE_SQL);expect(implementation.CORRECTION_BEGIN_SQL).toBeUndefined();
 const f=fixture(),tracked=fenced(f),a=tracked.binding.prepare('INSERT INTO t VALUES(1)'),b=tracked.binding.prepare('SELECT 2');
 const results=[{success:true,results:[]},{success:true,results:[{x:2}]},{success:true,results:[]}];f.setBatch(Promise.resolve(results));
 expect(await tracked.binding.batch([a,b])).toEqual(results.slice(0,2));
 const sent=f.batches[0][0];expect(sent).toHaveLength(3);expect(sent.slice(0,2)).toEqual([f.statements[0],f.statements[1]]);
 expect(f.prepares.at(-1)).toEqual([FENCE_SQL]);expect(sent[2].args).toEqual([1_040_000,OWNER]);expect(tracked.status().pending).toBe(0);
});
it('a fenced batch whose receipt does not account for the fence fails as unknown, never as a shortened success',async()=>{
 for(const receipt of[[{success:true,results:[]}],[{success:true,results:[]},{success:true,results:[]},{success:true,results:[]}],null,{}]){
  const f=fixture(),tracked=fenced(f);f.setBatch(Promise.resolve(receipt));
  await expect(tracked.binding.batch([tracked.binding.prepare('INSERT INTO t VALUES(1)')])).rejects.toThrow('correction_fence_receipt_invalid');
 }
});
it('a fenced binding refuses single-statement writes before dispatch; reads still run directly',async()=>{
 const f=fixture(),tracked=fenced(f);
 for(const sql of['INSERT INTO t VALUES(1)','UPDATE t SET x=1','DELETE FROM t','REPLACE INTO t VALUES(1)','  /* c */ insert into t values(1)','-- c\nupdate t set x=1','WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x','PRAGMA foreign_keys=OFF'])
  for(const method of['run','first','all','raw'])expect(()=>tracked.binding.prepare(sql).bind(1)[method]()).toThrow('correction_binding_unfenced_write');
 expect(f.executions).toEqual([]);f.setExecute(()=>Promise.resolve({in_flight:0}));
 for(const sql of['SELECT 1','/* chat */ SELECT a FROM t','  select 1','-- c\nSELECT 1','WITH x AS (SELECT 1) SELECT * FROM x'])expect(await tracked.binding.prepare(sql).first()).toEqual({in_flight:0});
 // Without a fence the binding stays a pure pass-through.
 const plain=implementation.createTrackedCorrectionBinding(f.db);await plain.binding.prepare('INSERT INTO t VALUES(1)').run();expect(f.executions.at(-1).name).toBe('run');
});
it('rejects an invalid fence at construction',()=>{
 const f=fixture();for(const fence of[{windowMs:999,owner:OWNER},{windowMs:60_001,owner:OWNER},{windowMs:120_001,owner:OWNER},{windowMs:Number.NaN,owner:OWNER},{windowMs:40_000,owner:OWNER,now:5},{owner:OWNER},{windowMs:40_000},{windowMs:40_000,owner:''},{windowMs:40_000,owner:'Not An Owner'},{windowMs:40_000,owner:'x'.repeat(65)},{}])expect(()=>implementation.createTrackedCorrectionBinding(f.db,{fence})).toThrow('Invalid tracked correction binding');
});
