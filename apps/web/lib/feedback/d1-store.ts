import type {AnyD1Database} from 'drizzle-orm/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import {withD1YouTubeCommit} from '@tsukimi/db/d1';
import {isFeedbackCategory,MAX_FEEDBACK_PER_PROFILE,MAX_FEEDBACK_PER_IP,MAX_ANON_FEEDBACK_PER_DAY,MAX_FEEDBACK_TOTAL} from '@/lib/feedback';
import type {FeedbackInput,FeedbackRow,FeedbackStore} from './store';
const utf8=new TextEncoder(),decoder=new TextDecoder();
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
function text(value:string|null,max:number,nullable=true):string|null {
 if(value===null&&nullable)return null;
 if(typeof value!=='string'||value.length>max||value.includes('\0'))throw Error('Invalid feedback text');
 return decoder.decode(utf8.encode(value));
}
function command(input:FeedbackInput):FeedbackInput {
 if(!input||!isFeedbackCategory(input.category)||input.profileId!==null&&!uuid.test(input.profileId)||typeof input.ipHash!=='string'||!/^[a-f0-9]{40}$/.test(input.ipHash)||typeof input.body!=='string'||!input.body.trim())throw Error('Invalid feedback command');
 const result={...input,profileId:input.profileId?.toLowerCase()??null,body:text(input.body,2000,false)!,pagePath:text(input.pagePath,512),userAgent:text(input.userAgent,256)};
 if(utf8.encode(JSON.stringify(result)).byteLength>16384)throw Error('Feedback input exceeds16KiB');
 return result;
}
/** Atomic native admission replaces one source CTE. No uncertain-write retry. */
export function createD1FeedbackStore(binding:Binding):FeedbackStore {
 async function run(sql:string,params:(string|null)[],maxRows:number,maxBytes:number,readOnly=false) {
  return withD1YouTubeCommit(5000,async()=>{
   const results=await binding.batch([binding.prepare(sql).bind(...params)]);
   const receipt=results?.[0];
   if(!Array.isArray(results)||results.length!==1||!receipt||receipt.success!==true||!Array.isArray(receipt.results)||receipt.results.length>maxRows||utf8.encode(JSON.stringify(results)).byteLength>maxBytes||!Number.isSafeInteger(receipt.meta?.rows_read)||receipt.meta.rows_read<0||!Number.isSafeInteger(receipt.meta?.rows_written)||receipt.meta.rows_written<0||!Number.isSafeInteger(receipt.meta?.size_after)||receipt.meta.size_after<0||readOnly&&receipt.meta.rows_written!==0)throw Error('Invalid feedback receipt; do not retry');
   if(!readOnly&&(receipt.results.length===0
    ? receipt.meta.changes!==0||receipt.meta.rows_written!==0
    : receipt.meta.changes!==1||receipt.meta.rows_written<1))throw Error('Unknown feedback insert acknowledgement; do not retry');
   return receipt.results as Record<string,unknown>[];
  },currentQueryAbortSignal());
 }
 return {
  async submit(input) {
   const c=command(input);
   const rows=await run(`WITH usage AS MATERIALIZED(SELECT
    (SELECT count(*) FROM(SELECT 1 FROM public__user_feedback WHERE user_id=? LIMIT ${MAX_FEEDBACK_PER_PROFILE})) AS profile_total,
    (SELECT count(*) FROM(SELECT 1 FROM public__user_feedback WHERE user_id IS NULL AND ip_hash=? LIMIT ${MAX_FEEDBACK_PER_IP})) AS sender_total,
    (SELECT count(*) FROM(SELECT 1 FROM public__user_feedback WHERE user_id IS NULL AND created_at>(strftime('%Y-%m-%dT%H:%M:%f','now','-24 hours')||'000Z') LIMIT ${MAX_ANON_FEEDBACK_PER_DAY})) AS anon_day,
    (SELECT count(*) FROM(SELECT 1 FROM public__user_feedback LIMIT ${MAX_FEEDBACK_TOTAL})) AS total_rows)
    INSERT INTO public__user_feedback(user_id,category,body,ip_hash,page_path,user_agent)
    SELECT ?,?,?,?,?,? FROM usage WHERE total_rows<${MAX_FEEDBACK_TOTAL} AND ${c.profileId?'profile_total<'+MAX_FEEDBACK_PER_PROFILE:'sender_total<'+MAX_FEEDBACK_PER_IP+' AND anon_day<'+MAX_ANON_FEEDBACK_PER_DAY}
    RETURNING id`,[c.profileId,c.ipHash,c.profileId,c.category,c.body,c.ipHash,c.pagePath,c.userAgent],1,4096);
   if(rows.some(r=>typeof r.id!=='string'||!uuid.test(r.id)))throw Error('Invalid feedback acknowledgement; do not retry');
   return rows.length===1;
  },
  async listAdmin() {
   const rows=await run(`SELECT f.id,f.category,f.body,f.page_path AS pagePath,f.user_agent AS userAgent,f.created_at AS createdAt,p.username,p.display_name AS displayName
    FROM public__user_feedback f LEFT JOIN public__user_profile p ON p.id=f.user_id ORDER BY f.created_at DESC LIMIT 50`,[],50,1048576,true);
   return rows.map(row=>{
    if(typeof row.id!=='string'||!uuid.test(row.id)||typeof row.category!=='string'||typeof row.body!=='string'||typeof row.createdAt!=='string'||!Number.isFinite(Date.parse(row.createdAt))||['pagePath','userAgent','username','displayName'].some(k=>row[k]!==null&&typeof row[k]!=='string'))throw Error('Invalid private feedback row');
    return {...row,createdAt:new Date(row.createdAt)} as unknown as FeedbackRow;
   });
  },
 };
}
