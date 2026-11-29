import type {NativePollRuntime} from '../lib/poll-runtime';

/** Observe acknowledged existing ingestion work. This adds no query, timer or
 * provider call. The notification hands persistent hook debt to the coalesced
 * coordinator; its failure cannot undo an already committed ingestion result.
 */
export function observeClaudeReviewerChanges(runtime:Pick<NativePollRuntime,'poll'|'status'>,notify:()=>void):()=>void{
 if(typeof runtime?.poll?.apply!=='function'||typeof runtime?.status?.changed!=='function'||typeof notify!=='function')throw Error('Invalid Claude reviewer change observer');
 const apply=runtime.poll.apply,changed=runtime.status.changed;
 let stopped=false;
 const notification=()=>{if(!stopped){try{notify();}catch{/* The committed poll result stays authoritative. */}}};
 const wrappedApply:typeof apply=async(...args)=>{
  const result=await apply.apply(runtime.poll,args);
  if(result?.outcome==='success'&&result.snapshot.liveCount+result.snapshot.scheduledCount>0&&
   (result.snapshot.inserted>0||result.snapshot.transitions>0||result.snapshot.visibleChanges>0))notification();
  return result;
 };
 const wrappedChanged:typeof changed=()=>{changed.call(runtime.status);notification();};
 runtime.poll.apply=wrappedApply;runtime.status.changed=wrappedChanged;
 return ()=>{stopped=true;if(runtime.poll.apply===wrappedApply)runtime.poll.apply=apply;if(runtime.status.changed===wrappedChanged)runtime.status.changed=changed;};
}
