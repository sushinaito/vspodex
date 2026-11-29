import {afterEach,expect,test,vi} from 'vitest';
import {currentQueryAbortSignal,withQueryAbort} from '@tsukimi/db';
const stub=vi.hoisted(()=>({execute:vi.fn()}));
vi.mock('./db',()=>({db:()=>({execute:stub.execute})}));
import {recordQuotaFireAndForget,drainQuotaAccounting} from './quota';
afterEach(()=>{vi.useRealTimers();stub.execute.mockReset();});

test('normal accounting can wait through a legacy provider request independently of poll cancellation',async()=>{
 vi.useFakeTimers();
 let finish!:()=>void,signal!:AbortSignal;
 stub.execute.mockImplementation(()=>{
  signal=currentQueryAbortSignal()!;
  return new Promise<void>(resolve=>finish=resolve);
 });
 const poll=new AbortController();
 await withQueryAbort(poll.signal,async()=>recordQuotaFireAndForget(1,'channels.list','fixkey'));
 poll.abort();await vi.advanceTimersByTimeAsync(25_000);
 expect(signal).not.toBe(poll.signal);expect(signal.aborted).toBe(false);
 finish();await drainQuotaAccounting();expect(stub.execute).toHaveBeenCalledTimes(1);
});

test('accounting grace cancels a stuck writer and never retries its ambiguous outcome',async()=>{
 vi.useFakeTimers();let signal!:AbortSignal;
 stub.execute.mockImplementation(()=>{
  signal=currentQueryAbortSignal()!;
  return new Promise<void>((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
 });
 recordQuotaFireAndForget(1,'channels.list','fixkey');const drain=drainQuotaAccounting();
 await vi.advanceTimersByTimeAsync(5_000);await drain;
 expect(signal.aborted).toBe(true);expect(stub.execute).toHaveBeenCalledTimes(1);
});
