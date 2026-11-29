import {expect,test,vi} from 'vitest';
import {runViewerRetention,VIEWER_RETENTION_LIMITS} from './viewer-retention';
import type {db} from './db';
function fixture(receipt:()=>unknown) {
 const execute=vi.fn().mockImplementation(async()=>[{receipt:receipt()}]);
 const database={transaction:vi.fn(async(fn:(tx:unknown)=>unknown)=>fn({execute:vi.fn().mockImplementationOnce(async()=>[]).mockImplementation(execute)}))};
 return {database:database as unknown as ReturnType<typeof db>,execute,transaction:database.transaction};
}
const signal=()=>new AbortController().signal;
test('global source mutation budget bounds the sum of rollup and expiration',async()=>{
 const f=fixture(()=>({state:'ok',rolled:2000,buckets:500,expiredRaw:3000,expiredRollups:0}));
 const result=await runViewerRetention(f.database,180,signal());expect(result.streams).toBe(10);
 expect(result.rolled+result.expiredRaw+result.expiredRollups).toBe(VIEWER_RETENTION_LIMITS.rows);
});
test('sparse streams stop at the stream bound without an unbounded loop',async()=>{
 const f=fixture(()=>({state:'ok',rolled:0,buckets:0,expiredRaw:0,expiredRollups:0}));
 expect((await runViewerRetention(f.database,180,signal())).streams).toBe(100);expect(f.transaction).toHaveBeenCalledTimes(100);
});
test.each(['disabled','cycle_complete'])('stops immediately when database returns %s',async state=>{
 const f=fixture(()=>({state}));expect((await runViewerRetention(f.database,180,signal())).state).toBe(state);expect(f.transaction).toHaveBeenCalledOnce();
});
test('aborted or expired runs admit no new transaction',async()=>{
 const f=fixture(()=>({state:'cycle_complete'})),abort=new AbortController();abort.abort();
 await expect(runViewerRetention(f.database,180,abort.signal)).rejects.toThrow();expect(f.transaction).not.toHaveBeenCalled();
 let clock=0;await runViewerRetention(f.database,180,signal(),()=>clock++===0?0:120001);expect(f.transaction).not.toHaveBeenCalled();
});
test('invalid bounds reject before database work',async()=>{
 const f=fixture(()=>({state:'cycle_complete'}));for(const days of [0,30,181,NaN,31.5])await expect(runViewerRetention(f.database,days,signal())).rejects.toThrow();expect(f.transaction).not.toHaveBeenCalled();
});
