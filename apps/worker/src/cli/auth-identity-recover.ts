import {assertAuthUuid} from '@tsukimi/db/d1';
import type {NativeWorkerRuntime} from '../lib/d1-worker-runtime';
/** Read/reconcile only by default. Each mutation flag is explicit and finite. */
export async function runAuthIdentityRecover({runtime,args=process.argv.slice(3),signal}:{runtime?:NativeWorkerRuntime;args?:string[];signal?:AbortSignal}={}){
 if(!runtime?.authSync)throw Error('Auth recovery requires an explicitly enabled native runtime');
 let claim:string|undefined,resumeMissing=false,ackConfirmed=false;const seen=new Set<string>();
 for(let i=0;i<args.length;i++){const key=args[i]!;if(seen.has(key))throw Error('Duplicate Auth recovery argument');seen.add(key);if(key==='--claim')claim=args[++i];else if(key==='--resume-missing')resumeMissing=true;else if(key==='--ack-confirmed')ackConfirmed=true;else throw Error('Invalid Auth recovery argument');}
 assertAuthUuid(claim);const result=await runtime.authSync.recover(claim,{resumeMissing,ackConfirmed},signal);console.log(JSON.stringify({authIdentityRecovery:result}));return result;
}
