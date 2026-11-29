import type {ApplySnapshotResult,SnapshotChannelMeta,SnapshotStream} from '@tsukimi/db';
import {withQueryDeadline} from '@tsukimi/db';
import {getNativeWebStore,currentNativeWebContext} from '@/lib/db/native-web-context';
import {createD1WebsubStore} from './d1-store';
import {createPostgresWebsubStore} from './postgres-store';
export type WebsubKind='youtube'|'clips';
export interface VerificationRecord {kind:WebsubKind;rowId:string;channelId:string;topic:string;expiresAt:Date|null;leaseSecondsRaw:string|null}
export interface WebsubEventInput {platformChannelId:string;platformVideoId:string;publishedAt:Date|null;processed:boolean}
export interface WebsubLink {channelId:string;linkId:string}
export interface WebsubSnapshot {channel:SnapshotChannelMeta;streams:SnapshotStream[]}
export interface WebsubStore {
 findTalent(channelId:string):Promise<WebsubLink|null>;
 applySnapshot(link:WebsubLink,channelId:string,snapshot:WebsubSnapshot):Promise<ApplySnapshotResult|null>;
 enqueue(input:WebsubEventInput):Promise<boolean>;
 lookupVerification(kind:WebsubKind,channelId:string):Promise<{id:string;subscribeAttemptedAt:Date|null}|null>;
 recordVerification(input:VerificationRecord):Promise<void>;
}
/** Trusted inactive request composition only. Ordinary callbacks remain PG. */
export function getWebsubStore():WebsubStore {return getNativeWebStore(createD1WebsubStore)??createPostgresWebsubStore();}

/** Mirrors the existing native ingest envelope ceiling, not a claim about all
 * real hub payloads. Payload fit remains a global native-activation gate. */
export const NATIVE_WEBSUB_BODY_BYTES=1_048_576;
export async function readWebsubBody(request:Request):Promise<string|Response> {
 if(!currentNativeWebContext())return request.text();
 const tooLarge=()=>new Response('WebSub payload exceeds native budget',{status:413});
 const length=request.headers.get('content-length');
 if(length&&/^\d+$/.test(length)&&Number(length)>NATIVE_WEBSUB_BODY_BYTES){void request.body?.cancel().catch(()=>{});return tooLarge();}
 // Same30s upper bound as one existing YouTube transport operation. A stalled
 // input cannot keep a native request's scope alive indefinitely.
 return withQueryDeadline(30000,async signal=>{
  const reader=request.body?.getReader();if(!reader)return '';
  const bytes=new Uint8Array(NATIVE_WEBSUB_BODY_BYTES);let size=0;
  const stop=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',stop,{once:true});
  try{
   while(true){signal.throwIfAborted();const item=await reader.read();signal.throwIfAborted();if(item.done)break;
    if(size+item.value.byteLength>NATIVE_WEBSUB_BODY_BYTES){stop();return tooLarge();}bytes.set(item.value,size);size+=item.value.byteLength;
   }
   return new TextDecoder().decode(bytes.subarray(0,size));
  }finally{signal.removeEventListener('abort',stop);reader.releaseLock();}
 },{signal:request.signal});
}
