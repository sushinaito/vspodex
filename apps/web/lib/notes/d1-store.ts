import type {AnyD1Database} from 'drizzle-orm/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import {createD1Db,encodeJsonb,withD1YouTubeCommit} from '@tsukimi/db/d1';
import type {NotesStore,NoteInput,NoteLimits,NoteAllocation,StreamNoteRow,MyNoteRow} from './store';
import type {NoteAdmissionReason} from './limits';
const utf8=new TextEncoder(),clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
function identity(value:string){if(typeof value!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))throw Error('Invalid note identity');return value.toLowerCase();}
function integer(value:unknown,min=0,max=Number.MAX_SAFE_INTEGER):value is number{return Number.isSafeInteger(value)&&Number(value)>=min&&Number(value)<=max;}
function limitsValid(limits:NoteLimits){if(!limits||!integer(limits.account,1,5000)||!integer(limits.site,1,100000)||limits.stream!==500||!integer(limits.databaseBytes,1,7000000000))throw Error('Invalid note limits');}
function validate(input:NoteInput){const result={...input,userId:identity(input.userId),streamId:identity(input.streamId)};if(typeof input.body!=='string'||!input.body.trim()||input.body.length>2000||input.positionSeconds!==null&&!integer(input.positionSeconds,0,2147483647))throw Error('Invalid note input');encodeJsonb(result);return result;}
function refusal(reason:NoteAdmissionReason,limits:NoteLimits):NoteAllocation{
 const errors={busy:'Notes are busy. Please try again shortly.',missing:'Stream not found.',scheduled:'直播尚未開始，無法新增筆記。',account:`已達帳號筆記上限（${limits.account}）。請刪除不需要的筆記後再試。`,stream:`已達此影片筆記上限（${limits.stream}）。`,site:'筆記儲存空間暫時已滿，請保留文字並稍後再試。',capacity:'筆記儲存空間暫時不足，請保留文字並稍後再試。',unavailable:'Note storage is unavailable. Please try again later.'};
 return {error:errors[reason],reason,limit:reason==='account'?limits.account:reason==='stream'?limits.stream:undefined};
}
function note(row:Record<string,unknown>):StreamNoteRow {
 if(typeof row.id!=='string'||typeof row.body!=='string'||row.position_seconds!==null&&!integer(row.position_seconds,0,2147483647)||typeof row.created_at!=='string'||!Number.isFinite(Date.parse(row.created_at)))throw Error('Invalid note row');
 return {id:identity(row.id),body:row.body,positionSeconds:row.position_seconds as number|null,createdAt:new Date(row.created_at)};
}

/** Native storage is selected only by a trusted request scope. One sample read
 * and one atomic command per create; unknown acknowledgements are not retried.
 * meta.size_after attests this D1 database, not PostgreSQL's cluster footprint.
 */
export function createD1NotesStore(binding:Binding):NotesStore {
 createD1Db(binding as AnyD1Database);
 async function batch(statements:Parameters<Binding['batch']>[0],maxRows:number,maxBytes:number,readOnly=false){
  const result=await binding.batch(statements);
  if(!Array.isArray(result)||result.length!==statements.length||utf8.encode(JSON.stringify(result)).byteLength>maxBytes||result.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows||!integer(r.meta?.rows_read)||!integer(r.meta?.rows_written)||!integer(r.meta?.size_after)||(readOnly&&r.meta.rows_written!==0)))throw Error('Invalid or over-bound note receipt; do not retry');
  return result;
 }
 const run=<T>(operation:()=>Promise<T>)=>withD1YouTubeCommit(5000,operation,currentQueryAbortSignal());
 async function read(sql:string,params:(string|number)[],maxRows:number){
  return run(async()=>{const [r]=await batch([binding.prepare(sql).bind(...params)],maxRows,8*1024*1024,true);return r!.results as Record<string,unknown>[];});
 }
 return {
  async allocate(input,limits){
   input=validate(input);limitsValid(limits);
   return run(async()=>{
    const [receipt]=await batch([binding.prepare(`SELECT id,generation,${clock} AS now FROM app_note_capacity WHERE id=1`)],1,4096,true);
    const row=receipt!.results[0] as {id:number;generation:number;now:number}|undefined;
    if(!row)return refusal('unavailable',limits);
    if(row.id!==1||!integer(row.generation)||!integer(row.now)||!integer(receipt!.meta.size_after,1))throw Error('Invalid note capacity sample; do not retry');
    const noteId=crypto.randomUUID(),request=encodeJsonb({noteId,input,limits,sample:{generation:row.generation,now:row.now,bytes:receipt!.meta.size_after}});
    if(utf8.encode(request).byteLength>16384)throw Error('Note command exceeds16KiB');
    currentQueryAbortSignal()?.throwIfAborted();
    const receipts=await batch([
     binding.prepare('INSERT INTO app_note_command(id,request) VALUES(1,?)').bind(request),
     binding.prepare("SELECT c.outcome,n.id,n.body,n.position_seconds,n.created_at FROM app_note_command c LEFT JOIN public__stream_note n ON c.outcome='ok' AND n.id=json_extract(c.request,'$.noteId') WHERE c.id=1"),
     binding.prepare('DELETE FROM app_note_command WHERE id=1'),
    ],1,65536);
    const result=receipts[1]!.results;
    if(result.length!==1)throw Error('Missing note acknowledgement; do not retry');
    const value=result[0] as Record<string,unknown>;
    if(value.outcome==='ok'){
     const saved=note(value);
     if(saved.id!==noteId||saved.body!==input.body||saved.positionSeconds!==input.positionSeconds)throw Error('Mismatched note acknowledgement; do not retry');
     return {note:{...saved,createdAt:saved.createdAt.toISOString()}};
    }
    if(!['busy','missing','scheduled','account','stream','site','capacity','unavailable'].includes(String(value.outcome))||value.id!==null)throw Error('Invalid note decision; do not retry');
    return refusal(value.outcome as NoteAdmissionReason,limits);
   });
  },
  async listStream(userId,streamId){
   const rows=await read('SELECT id,body,position_seconds,created_at FROM public__stream_note WHERE user_id=? AND stream_id=? ORDER BY created_at DESC LIMIT 501',[identity(userId),identity(streamId)],500);
   return rows.map(note);
  },
  async listMy(userId,limit){
   userId=identity(userId);if(!integer(limit,1,500))throw Error('Invalid note page');
   const rows=await read(`SELECT n.id,n.body,n.position_seconds,n.created_at,s.id AS stream_id,s.title AS stream_title,s.thumbnail_url AS stream_thumbnail_url,s.platform AS stream_platform,s.platform_video_id AS stream_platform_video_id,s.status AS stream_status,c.id AS channel_id,c.slug AS channel_slug,c.display_name AS channel_display_name,c.avatar_url AS channel_avatar_url
    FROM public__stream_note n JOIN public__stream s ON s.id=n.stream_id JOIN public__channel c ON c.id=s.channel_id WHERE n.user_id=? ORDER BY n.created_at DESC LIMIT ?`,[userId,limit],limit);
   return rows.map(row=>({...note(row),stream:{id:String(row.stream_id),title:String(row.stream_title),thumbnailUrl:row.stream_thumbnail_url as string|null,platform:row.stream_platform as MyNoteRow['stream']['platform'],platformVideoId:String(row.stream_platform_video_id),status:row.stream_status as MyNoteRow['stream']['status']},channel:{id:String(row.channel_id),slug:String(row.channel_slug),displayName:String(row.channel_display_name),avatarUrl:row.channel_avatar_url as string|null}}));
  },
  async delete(userId,noteId){
   userId=identity(userId);noteId=identity(noteId);
   await run(()=>batch([binding.prepare('DELETE FROM public__stream_note WHERE id=? AND user_id=?').bind(noteId,userId)],0,4096));
  },
 };
}
