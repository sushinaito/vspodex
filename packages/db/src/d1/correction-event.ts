import type {AnyD1Database} from 'drizzle-orm/d1';
import {prepareReviewEvent,type CursorEventResult} from './cursor-event';
import {withD1YouTubeCommit} from './youtube-admission';
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;

/** The named Grok tool's16-member operation. Its trusted bearer boundary owns
 * this authority; no Cursor batch identity is accepted or synthesized here. */
export async function createD1CorrectionEvent(binding:Binding,eventInput:unknown,memberInput:unknown,signal?:AbortSignal):Promise<CursorEventResult> {
  const {event,members}=prepareReviewEvent(eventInput,memberInput,16);
  const request=JSON.stringify({event,members});
  if(bytes(request)>24576)throw new Error('Normalized correction event exceeds24KiB');
  signal?.throwIfAborted();
  try {
    const result=await withD1YouTubeCommit(3000,()=>binding.batch([
      binding.prepare("INSERT INTO app_correction_event(id,request,started_ms)VALUES(1,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(request),
      binding.prepare("SELECT json_object('status',status,'changed',changed,'event_id',CASE WHEN status='applied' THEN json_extract(request,'$.event.id') END) wire FROM app_correction_event WHERE id=1"),
      binding.prepare("UPDATE app_correction_event SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
    ]),signal);
    if(!Array.isArray(result)||result.length!==3||bytes(JSON.stringify(result))>4096||result.some(r=>!r||r.success!==true||!Array.isArray(r.results)||!Number.isSafeInteger(r.meta?.changes)||r.meta.changes<0))throw new Error('Invalid correction event receipt');
    const rows=result[1]!.results as {wire?:unknown}[];
    if(rows.length!==1||typeof rows[0]!.wire!=='string')throw new Error('Missing correction event receipt');
    const value=JSON.parse(rows[0]!.wire) as Record<string,unknown>;
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='changed,event_id,status')throw new Error('Invalid correction event outcome');
    if(value.status==='applied'&&value.event_id===event.id&&value.changed===members.length)return {status:'applied',event_id:event.id,changed:members.length};
    if(['stale','out_of_scope','conflict'].includes(value.status as string)&&value.changed===0&&value.event_id===null)return {status:value.status as 'stale'|'out_of_scope'|'conflict',changed:0};
    throw new Error('Unknown correction event outcome');
  }catch(cause){throw new Error('Correction event rejected or unknown; verify state before any later attempt',{cause});}
}
