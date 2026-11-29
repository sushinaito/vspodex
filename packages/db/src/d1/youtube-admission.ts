import type {AnyD1Database} from 'drizzle-orm/d1';
import {PlatformError} from '@tsukimi/platform';
import {admissionStartedAt,decodeYouTubeAdmission,YouTubeDispatchAuthorization,
  type YouTubeAdmission,type YouTubeAdmissionReceipt} from '@tsukimi/platform';
import {youtubeQuotaDay} from '@tsukimi/platform';
import type {YouTubeStatusCandidate} from '@tsukimi/platform';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
export interface YouTubeAdmissionInput {
  bucket:'ordinary'|'search';
  lane:'background'|'status'|'comments';
  keySuffix:string;
  dailyLimit:number;
  expectedFrame?:number|null;
  reconcile?:boolean;
}
export interface YouTubeAdmissionCalendar {day:string;previous:string;next:string;lo:number;hi:number}
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
let cachedCalendar:Readonly<YouTubeAdmissionCalendar>|undefined;

/** Calendar hints come from the runtime IANA database. SQL admits only while
 * its own clock is inside these bounds; application clock skew fails closed.
 * Binary search avoids guessed offsets and handles 23/24/25-hour Pacific days.
 */
export function youtubeAdmissionCalendar(at=new Date()):Readonly<YouTubeAdmissionCalendar> {
  const ms=at.valueOf();
  if(!Number.isFinite(ms)||at.getUTCFullYear()<2000||at.getUTCFullYear()>9998)throw new Error('Invalid admission date');
  if(cachedCalendar&&ms>=cachedCalendar.lo&&ms<cachedCalendar.hi)return cachedCalendar;
  const day=youtubeQuotaDay(at),mid=Date.parse(day+'T00:00:00Z');
  const boundary=(target:string,approx:number)=>{
    let lo=approx-86_400_000,hi=approx+86_400_000;
    while(lo<hi){const m=lo+Math.floor((hi-lo)/2);if(youtubeQuotaDay(new Date(m))<target)lo=m+1;else hi=m;}
    return lo;
  };
  const previous=new Date(mid-86_400_000).toISOString().slice(0,10),next=new Date(mid+86_400_000).toISOString().slice(0,10);
  const lo=boundary(day,mid),hi=boundary(next,mid+86_400_000);
  if(ms<lo||ms>=hi||![23,24,25].includes((hi-lo)/3_600_000))throw new Error('Unsupported Pacific admission calendar');
  return cachedCalendar=Object.freeze({day,previous,next,lo,hi});
}

/** The D1 counterpart of QueryDeadlineError, with the same message. It is a
 * separate class so callers that cancel on QueryDeadlineError keep their
 * behaviour; the poll's early retry recognises both. `operation` names the
 * caller when one is known and never enters the message.
 */
export class D1DeadlineError extends Error {
  constructor(readonly timeoutMs:number,readonly operation?:string){super(`Database operation exceeded ${timeoutMs}ms`);this.name='D1DeadlineError';}
}

let operationLabel:(()=>string|undefined)|undefined;
/** Where this process keeps its caller label: the daemon's producer label. Read
 * when a deadline starts, so no call site passes one. It only names a deadline
 * and changes no outcome. The web registers none, so `operation` stays unset there.
 */
export function setD1OperationLabel(read:()=>string|undefined):void {operationLabel=read;}

/** D1 has no per-query cancellation. Stop waiting at the original one-second
 * admission bound, retain a possibly committed debit, and never retry/refund.
 * A late continuation cannot return a dispatch authority to the caller.
 */
export async function withD1YouTubeCommit<T>(timeoutMs:number,run:()=>Promise<T>,signal?:AbortSignal):Promise<T> {
  signal?.throwIfAborted();
  const started=performance.now(),operation=operationLabel?.();
  let timer:ReturnType<typeof setTimeout>|undefined,abort:(()=>void)|undefined;
  const stopped=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(new D1DeadlineError(timeoutMs,operation)),timeoutMs);
    abort=()=>reject(signal?.reason??new Error('Admission aborted'));
    signal?.addEventListener('abort',abort,{once:true});
  });
  try{
    const result=await Promise.race([run(),stopped]);
    signal?.throwIfAborted();
    if(performance.now()-started>=timeoutMs)throw new D1DeadlineError(timeoutMs,operation);
    return result;
  }finally{clearTimeout(timer);if(abort)signal?.removeEventListener('abort',abort);}
}

/** One independent committed batch; never place HTTP inside it. The temporary
 * row is removed by the final statement's clock fence before COMMIT. There is
 * deliberately no durable/replayable permit: an unknown debit stays spent.
 */
export async function requestYouTubeAdmission(binding:Binding,input:YouTubeAdmissionInput,signal?:AbortSignal):Promise<{wire:unknown;serverNowMs:number}> {
  if(!input||!['ordinary','search'].includes(input.bucket)||!['background','status','comments'].includes(input.lane)
    ||typeof input.keySuffix!=='string'||input.keySuffix.length!==6||input.keySuffix.includes('\0')||/[\uD800-\uDFFF]/u.test(input.keySuffix)
    ||!Number.isInteger(input.dailyLimit)||input.dailyLimit<1||input.dailyLimit>60000
    ||(input.lane!=='background'&&input.bucket!=='ordinary')
    ||(input.expectedFrame!=null&&(!Number.isSafeInteger(input.expectedFrame)||input.expectedFrame<0))
    ||(input.reconcile!==undefined&&typeof input.reconcile!=='boolean'))throw new Error('Invalid YouTube admission request');
  signal?.throwIfAborted();
  const request=JSON.stringify({bucket:input.bucket,lane:input.lane,keySuffix:input.keySuffix,dailyLimit:input.dailyLimit,
    expectedFrame:input.expectedFrame??null,reconcile:input.reconcile??false,calendar:youtubeAdmissionCalendar()});
  const result=await withD1YouTubeCommit(1000,async()=>await binding.batch([
    binding.prepare('INSERT INTO app_youtube_admission(id,request) VALUES(1,?)').bind(request),
    binding.prepare(`SELECT wire,${clockSQL} AS serverNowMs FROM app_youtube_admission WHERE id=1`),
    binding.prepare(`UPDATE app_youtube_admission SET final_ms=${clockSQL} WHERE id=1`),
  ]) as Array<{success:boolean;results:unknown[]}>,signal);
  if(result.length!==3||result.some((r:{success?:boolean})=>!r.success))throw new Error('Unknown YouTube admission outcome; do not dispatch or retry');
  const rows=result[1]?.results as Array<{wire:string|null;serverNowMs:number}>;
  if(!Array.isArray(rows)||rows.length!==1||!Number.isFinite(rows[0]?.serverNowMs)
    ||(rows[0]!.wire!==null&&typeof rows[0]!.wire!=='string'))throw new Error('Missing YouTube admission acknowledgement; do not dispatch or retry');
  return {wire:rows[0]!.wire===null?null:JSON.parse(rows[0]!.wire),serverNowMs:rows[0]!.serverNowMs};
}

export function createYouTubeAdmission(binding:Binding,dailyLimit:number):YouTubeAdmission {
  return async(request,signal)=>{
    if(request.attempts!==1)throw new Error('Background admission authorizes one immediate request');
    signal?.throwIfAborted();const started=admissionStartedAt();
    const {wire}=await requestYouTubeAdmission(binding,{...request,lane:'background',dailyLimit},signal);
    signal?.throwIfAborted();
    if(!wire)throw new PlatformError('YouTube quota admission unavailable or exhausted',undefined,'quota_exceeded');
    return new YouTubeDispatchAuthorization(decodeYouTubeAdmission(wire,request),started);
  };
}
export type YouTubeStatusFrame=Partial<YouTubeAdmissionReceipt>&{
  mode:string;generation:number;frame:number|null;overflow:boolean|null;enteredAt:string|null;paused:boolean|null;work:YouTubeStatusCandidate[];
};
export async function claimYouTubeStatusFrame(binding:Binding,frame:number|null,keySuffix:string,dailyLimit:number,signal?:AbortSignal,reconcile=false):Promise<{receipt:YouTubeStatusFrame|null;serverNowMs:number}> {
  const {wire:r,serverNowMs}=await requestYouTubeAdmission(binding,{bucket:'ordinary',lane:'status',keySuffix,dailyLimit,expectedFrame:frame,reconcile},signal);
  if(r===null)return {receipt:null,serverNowMs};
  if(!Array.isArray(r)||r.length!==9||!Array.isArray(r[7])||!Array.isArray(r[8])||r[8].length>100
    ||!['legacy','fast','fallback','maintenance'].includes(r[0])||!Number.isSafeInteger(r[1]))throw new Error('Invalid status wire receipt');
  const work:YouTubeStatusCandidate[]=r[8].map((c:unknown)=>{
    if(!Array.isArray(c)||c.length!==3||typeof c[0]!=='string'||!Number.isSafeInteger(c[1])||!/^UC[A-Za-z0-9_-]{22}$/.test(r[7][c[1]])
      ||!/^[A-Za-z0-9_-]{11}$/.test(c[0])||(c[2]!==0&&c[2]!==1))throw new Error('Invalid status work receipt');
    return [c[0],r[7][c[1]],c[2]];
  });
  const permit=r[6]?decodeYouTubeAdmission(r[6],{bucket:'ordinary',keySuffix,attempts:Math.ceil(work.length/50)}):{};
  return {receipt:{...permit,mode:r[0],generation:r[1],frame:r[2],overflow:r[3],enteredAt:r[4],paused:r[5],work},serverNowMs};
}
