import type {AnyD1Database} from 'drizzle-orm/d1';
import {encodeJsonb} from './values';
import {withD1YouTubeCommit} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
/** Fixed named correction only. Old audit JSON is transformed losslessly inside
 * D1; the caller receives only status/count, never descriptions or audit text. */
export async function correctD1Classification(binding:Binding,input:Record<string,unknown>,signal?:AbortSignal):Promise<Record<string,unknown>> {
  const args=JSON.parse(encodeJsonb(input)) as Record<string,unknown>;
  if(typeof args.stream_id!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(args.stream_id))throw new Error('Invalid classification stream');
  args.stream_id=args.stream_id.toLowerCase();
  for(const field of ['host_revision','expected_revision'])if(typeof args[field]!=='string'||!/^[a-f0-9]{32}$/.test(args[field] as string))throw new Error('Invalid classification revision');
  // Same caller-generated UTC audit time as the original named operation.
  args.audit_at=new Date().toISOString();
  const request=JSON.stringify(args);if(bytes(request)>16384)throw new Error('Classification correction exceeds16KiB');
  signal?.throwIfAborted();
  try {
    const result=await withD1YouTubeCommit(3000,()=>binding.batch([
      binding.prepare("INSERT INTO app_correction_classification(id,request,started_ms)VALUES(1,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(request),
      binding.prepare("SELECT json_object('status',status,'changed',changed) wire FROM app_correction_classification WHERE id=1"),
      binding.prepare("UPDATE app_correction_classification SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
    ]),signal);
    if(!Array.isArray(result)||result.length!==3||bytes(JSON.stringify(result))>4096||result.some(r=>!r||r.success!==true||!Array.isArray(r.results)||!Number.isSafeInteger(r.meta?.changes)||r.meta.changes<0))throw new Error('Invalid classification receipt');
    const rows=result[1]!.results as {wire?:unknown}[];if(rows.length!==1||typeof rows[0]!.wire!=='string'||bytes(rows[0]!.wire)>2048)throw new Error('Missing classification receipt');
    const value=JSON.parse(rows[0]!.wire) as Record<string,unknown>;
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='changed,status'||!['applied','stale','out_of_scope','unchanged','unknown_mapping','audit_limit'].includes(value.status as string)||value.changed!==(value.status==='applied'?1:0))throw new Error('Unknown classification outcome');
    return value;
  }catch(cause){throw new Error('Classification correction rejected or unknown; verify state before any later attempt',{cause});}
}
