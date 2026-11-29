import {expect,it,vi} from 'vitest';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-changes').catch(()=>({}));
const install=(runtime:unknown,notify:unknown)=>implementation.observeClaudeReviewerChanges(runtime,notify);
const success=(snapshot:Record<string,number>)=>({outcome:'success',snapshot:{inserted:0,transitions:0,visibleChanges:0,liveCount:0,scheduledCount:0,...snapshot}});
it('notifies only after an acknowledged relevant native apply and preserves its exact result',async()=>{
 const result=success({inserted:1,scheduledCount:1}),apply=vi.fn(async()=>result),changed=vi.fn(),notify=vi.fn(),runtime={poll:{apply},status:{changed}};
 const stop=install(runtime,notify);expect(notify).not.toHaveBeenCalled();expect(apply).not.toHaveBeenCalled();
 expect(await runtime.poll.apply()).toBe(result);expect(notify).toHaveBeenCalledOnce();stop();await runtime.poll.apply();expect(notify).toHaveBeenCalledOnce();expect(runtime.poll.apply).toBe(apply);
});
it('never wakes on an unknown apply, unchanged rows or failed provider result',async()=>{
 const apply=vi.fn().mockRejectedValueOnce(Error('unknown')).mockResolvedValueOnce(success({})).mockResolvedValueOnce({outcome:'adapter_failed',snapshot:null});
 const notify=vi.fn(),runtime={poll:{apply},status:{changed:vi.fn()}};install(runtime,notify);await expect(runtime.poll.apply()).rejects.toThrow('unknown');await runtime.poll.apply();await runtime.poll.apply();expect(notify).not.toHaveBeenCalled();
});
it('preserves the existing status revalidation and adds an immediate reviewer notification',()=>{
 const changed=vi.fn(),notify=vi.fn(),runtime={poll:{apply:vi.fn()},status:{changed}};const stop=install(runtime,notify);runtime.status.changed();expect(changed).toHaveBeenCalledOnce();expect(notify).toHaveBeenCalledOnce();stop();expect(runtime.status.changed).toBe(changed);
});
it('a notifier error cannot turn a committed poll result into an ingestion failure',async()=>{
 const result=success({transitions:1,liveCount:1}),runtime={poll:{apply:vi.fn(async()=>result)},status:{changed:vi.fn()}};install(runtime,()=>{throw Error('bad notification');});expect(await runtime.poll.apply()).toBe(result);expect(()=>runtime.status.changed()).not.toThrow();
});
