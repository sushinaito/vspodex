import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit,youtubeAdmissionCalendar} from './youtube-admission';
import {encodeJsonb} from './values';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
export type CursorEvidenceRole='cursor_batch_reviewer'|'grok_second_pass';
export interface CursorEvidenceScope {stream_id:string;batch_id?:string|null;owner_id?:string|null}
export type CursorEvidenceDisposition='admitted'|'out_of_scope'|'lookup_budget_denied';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
export function validateCursorEvidenceScope(input:CursorEvidenceScope,role:CursorEvidenceRole) {
  if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).some(k=>!['stream_id','batch_id','owner_id'].includes(k))||
    typeof input.stream_id!=='string'||!uuid.test(input.stream_id)||
    (role==='cursor_batch_reviewer'?(typeof input.batch_id!=='string'||!uuid.test(input.batch_id)||typeof input.owner_id!=='string'||!uuid.test(input.owner_id)):
      input.batch_id!=null||input.owner_id!=null))throw new Error('Invalid Cursor evidence scope');
}
/** Role is a trusted server configuration, never a request-selected SQL role.
 * Keep this primitive behind the dedicated authenticated reviewer transport.
 */
export function createD1CursorEvidenceReservation(binding:Binding,role:CursorEvidenceRole) {
  if(!['cursor_batch_reviewer','grok_second_pass'].includes(role))throw new Error('Unsupported Cursor evidence role');
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw new Error('Native Cursor evidence binding required');
  return {async reserve(input:CursorEvidenceScope,signal?:AbortSignal):Promise<CursorEvidenceDisposition> {
    validateCursorEvidenceScope(input,role);signal?.throwIfAborted();
    const request=encodeJsonb({...input,role,calendar:youtubeAdmissionCalendar()});
    if(new TextEncoder().encode(request).byteLength>1024)throw new Error('Cursor evidence command exceeds 1 KiB');
    const result=await withD1YouTubeCommit(3000,()=>binding.batch([
      binding.prepare('INSERT INTO app_cursor_evidence(id,request) VALUES(1,?)').bind(request),
      binding.prepare('SELECT wire FROM app_cursor_evidence WHERE id=1'),
      binding.prepare(`UPDATE app_cursor_evidence SET final_ms=${clock} WHERE id=1`),
    ]),signal);
    const unknown=()=>new Error('Unknown Cursor evidence reservation; do not retry or refund');
    if(!Array.isArray(result)||result.length!==3||new TextEncoder().encode(JSON.stringify(result)).byteLength>16384)throw unknown();
    for(let i=0;i<3;i++){
      const r=result[i];
      if(!r||r.success!==true||!Array.isArray(r.results)||r.results.length!==(i===1?1:0)||!Number.isSafeInteger(r.meta?.changes)||(i===1?r.meta.changes!==0:r.meta.changes<1))throw unknown();
    }
    const row=result[1]!.results[0] as Record<string,unknown>;
    if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).join(',')!=='wire'||
      !['admitted','out_of_scope','lookup_budget_denied'].includes(row.wire as string))throw unknown();
    return row.wire as CursorEvidenceDisposition;
  }};
}
