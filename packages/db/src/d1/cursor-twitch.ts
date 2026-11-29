import type {AnyD1Database} from 'drizzle-orm/d1';
import type {CursorEvidenceRole} from './cursor-evidence';
import {encodeJsonb} from './values';
import {normalizeReviewTimestamp} from './cursor-event';
import {withD1YouTubeCommit} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
interface Input {evidence:unknown;batch_id?:string|null;owner_id?:string|null}
export type CursorTwitchResult={status:'deferred';applied:0;row:null}|
  {status:'applied';applied:1;row:{id:string;platform_video_id:string;status:'live'}};
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
const plain=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&[null,Object.prototype].includes(Object.getPrototypeOf(v));
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ids=['host_id','external_id'],times=['started_at','observed_at','expected_updated_at'];
const texts=['broadcaster_id','handle','broadcast_id','title','thumbnail_url'];
const identity=(value:unknown)=>{if(typeof value!=='string'||!uuid.test(value))throw new Error('Invalid Cursor Twitch identity');return value.toLowerCase();};

/** The original Cursor static upsert, not Grok's correction/fallback policy.
 * Role is selected by trusted composition, never by an HTTP request. No API
 * research, connection, claim, retry, lease renewal or finish is performed.
 */
export function createD1CursorTwitchWriter(binding:Binding,role:CursorEvidenceRole){
  if(!['cursor_batch_reviewer','grok_second_pass'].includes(role))throw new Error('Unsupported Cursor Twitch role');
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw new Error('Native Cursor Twitch binding required');
  return {async upsert(input:Input,signal?:AbortSignal):Promise<CursorTwitchResult>{
    if(!plain(input)||Object.keys(input).some(k=>!['evidence','batch_id','owner_id'].includes(k))||!plain(input.evidence))throw new Error('Invalid Cursor Twitch input');
    const batch=role==='cursor_batch_reviewer'?identity(input.batch_id):null,owner=role==='cursor_batch_reviewer'?identity(input.owner_id):null;
    if(role==='grok_second_pass'&&(input.batch_id!=null||input.owner_id!=null))throw new Error('Scheduled Twitch role cannot select a batch');
    // Original Python helper measures compact UTF-8 evidence, including ignored
    // JSON fields, before jsonb_to_record. Keep that8KiB gate and copy before I/O.
    const evidence=JSON.parse(encodeJsonb(input.evidence)) as Record<string,unknown>;
    if(bytes(JSON.stringify(evidence))>8192)throw new Error('Cursor Twitch evidence exceeds8KiB');
    const normalized:Record<string,string|null>={};
    for(const key of ids)normalized[key]=evidence[key]==null?null:identity(evidence[key]);
    for(const key of times)normalized[key]=normalizeReviewTimestamp(evidence[key]);
    for(const key of texts){const value=evidence[key]??null;if(value!==null&&typeof value!=='string')throw new Error('Invalid Cursor Twitch text');normalized[key]=value;}
    const request=JSON.stringify(normalized);
    if(bytes(request)>9216)throw new Error('Normalized Cursor Twitch evidence exceeds9KiB');
    signal?.throwIfAborted();
    try{
      const result=await withD1YouTubeCommit(5000,()=>binding.batch([
        binding.prepare("INSERT INTO app_cursor_twitch(id,role,batch_id,owner_id,request,started_ms)VALUES(1,?,?,?,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(role,batch,owner,request),
        binding.prepare('SELECT wire FROM app_cursor_twitch WHERE id=1'),
        binding.prepare("UPDATE app_cursor_twitch SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
      ]),signal);
      if(!Array.isArray(result)||result.length!==3||bytes(JSON.stringify(result))>4096||result.some(r=>!r||r.success!==true||!Array.isArray(r.results)||!Number.isSafeInteger(r.meta?.changes)||r.meta.changes<0))throw new Error('Invalid Cursor Twitch receipt');
      const rows=result[1]!.results as Record<string,unknown>[];
      if(rows.length!==1||typeof rows[0]!.wire!=='string'||bytes(rows[0]!.wire)>512)throw new Error('Missing Cursor Twitch receipt');
      const value:unknown=JSON.parse(rows[0]!.wire);
      if(!plain(value)||Object.keys(value).sort().join(',')!=='applied,row,status')throw new Error('Invalid Cursor Twitch outcome');
      if(value.status==='deferred'&&value.applied===0&&value.row===null)return {status:'deferred',applied:0,row:null};
      if(value.status==='applied'&&value.applied===1&&plain(value.row)&&Object.keys(value.row).sort().join(',')==='id,platform_video_id,status'&&
        typeof value.row.id==='string'&&uuid.test(value.row.id)&&value.row.platform_video_id===normalized.broadcast_id&&value.row.status==='live'){
        return {status:'applied',applied:1,row:{id:value.row.id,platform_video_id:value.row.platform_video_id as string,status:'live'}};
      }
      throw new Error('Unknown Cursor Twitch outcome');
    }catch(cause){throw new Error('Cursor Twitch write rejected or unknown; verify state before any later attempt',{cause});}
  }};
}
