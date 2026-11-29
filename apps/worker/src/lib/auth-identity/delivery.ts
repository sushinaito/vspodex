import {randomUUID} from 'node:crypto';
import {assertAuthEvent,assertAuthUuid,assertAuthSyncOptions,type AuthDeletionEvent,type AuthDeletionProof,type AuthIdentitySync,type AuthSyncOptions} from '@tsukimi/db/d1';
export interface AuthClaim {sourceId:string;namespace:string;claimId:string;status:'claimed'|'empty'|'blocked'|'deferred'|'absent';events:AuthDeletionEvent[]}
export interface AuthDeletionSource {claim(id:string,signal?:AbortSignal):Promise<unknown>;inspect(id:string,signal?:AbortSignal):Promise<unknown>;ack(id:string,proofs:AuthDeletionProof[],signal?:AbortSignal):Promise<void>;close():Promise<void>}
export function parseAuthClaim(value:unknown,o:AuthSyncOptions):AuthClaim {
 if(!value||typeof value!=='object'||Array.isArray(value)||Buffer.byteLength(JSON.stringify(value))>2048)throw Error('Invalid Auth claim receipt');const c=value as AuthClaim;
 if(Object.keys(c).sort().join(',')!=='claimId,events,namespace,sourceId,status'||c.sourceId!==o.sourceId||c.namespace!==o.namespace||!['claimed','empty','blocked','deferred','absent'].includes(c.status)||!Array.isArray(c.events)||c.events.length>5)throw Error('Invalid Auth claim binding');
 assertAuthUuid(c.claimId);for(const e of c.events)assertAuthEvent(e);if((c.status==='claimed')!==(c.events.length>0)||new Set(c.events.map(e=>e.eventId)).size!==c.events.length)throw Error('Invalid Auth claim events');return c;
}
export function createAuthIdentityDelivery(source:AuthDeletionSource,target:AuthIdentitySync,options:AuthSyncOptions){
 assertAuthSyncOptions(options);let stopped=false,lastAt=0,running=false;
 async function recover(claimId:string,{resumeMissing=false,ackConfirmed=false}:{resumeMissing?:boolean;ackConfirmed?:boolean}={},signal?:AbortSignal){
  assertAuthUuid(claimId);const c=parseAuthClaim(await source.inspect(claimId,signal),options);if(c.claimId!==claimId||!['claimed','empty','absent'].includes(c.status))throw Error('Auth recovery claim mismatch');
  if(c.status==='absent')return {claimId,claimRecorded:false,confirmed:0,missing:0,acknowledged:0};
  const proofs:AuthDeletionProof[]=[];let missing=0;
  for(const e of c.events){let p=await target.inspect(e,signal);if(!p&&resumeMissing)p=await target.deliver(e,signal);if(p)proofs.push(p);else missing++;}
  if(ackConfirmed&&proofs.length)await source.ack(claimId,proofs,signal);
  return {claimId,claimRecorded:true,confirmed:proofs.length,missing,acknowledged:ackConfirmed?proofs.length:0};
 }
 return {recover,close:()=>source.close(),async tick(signal?:AbortSignal){
  if(stopped)throw Error('Auth delivery stopped; reconcile the retained claim');if(running||Date.now()-lastAt<900000)return;
  running=true;lastAt=Date.now();const claimId=randomUUID();let recoveryClaim:string=claimId;
  try{const c=parseAuthClaim(await source.claim(claimId,signal),options);if(c.status==='blocked'){recoveryClaim=c.claimId;throw Error('Auth delivery pending claim '+c.claimId);}if(c.claimId!==claimId||c.status==='absent')throw Error('Auth claim response mismatch');if(c.status!=='claimed')return;
   const proofs:AuthDeletionProof[]=[];for(const e of c.events)proofs.push(await target.deliver(e,signal));await source.ack(claimId,proofs,signal);
  }catch(cause){stopped=true;throw new Error('Auth delivery uncertain; reconcile claim '+recoveryClaim,{cause});}finally{running=false;}
 }};
}
