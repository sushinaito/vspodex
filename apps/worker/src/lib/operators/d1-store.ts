import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {runViewerRetentionBatches,type ViewerRetentionReceipt} from '../viewer-retention';
import type {OperatorStore,SpanRow,ViewerMaintenance} from './store';
import {VIEWER_MAINTENANCE_SQL,VIEWER_RECEIPT_INDEX} from './viewer-sql';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const encoder=new TextEncoder(),uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SPAN_PAGE_BYTES=3*1024*1024;
function identity(value:string) {if(typeof value!=='string'||!uuid.test(value))throw Error('Invalid operator identity');return value.toLowerCase();}
function receipt(value:unknown,limit:number,readOnly=false) {
 if(!value||typeof value!=='object')throw Error('Missing operator receipt');
 const row=value as {success?:unknown;results?:unknown;meta?:{rows_read?:unknown;rows_written?:unknown;size_after?:unknown;changes?:unknown}};
 if(row.success!==true||!Array.isArray(row.results)||row.results.length>limit
  ||typeof row.meta?.rows_read!=='number'||!Number.isSafeInteger(row.meta.rows_read)||row.meta.rows_read<0
  ||typeof row.meta.rows_written!=='number'||!Number.isSafeInteger(row.meta.rows_written)||row.meta.rows_written<0
  ||typeof row.meta.size_after!=='number'||!Number.isSafeInteger(row.meta.size_after)||row.meta.size_after<0
  ||(readOnly&&row.meta.rows_written!==0))throw Error('Invalid operator receipt');
 return {results:row.results as Record<string,unknown>[],meta:row.meta as {rows_read:number;rows_written:number;size_after:number;changes?:number}};
}

/** Explicit native operator composition. No provider requests, retries, fallback
 * or automatic schedule is introduced. Transfer/activation remain separate. */
export function createD1OperatorStore(binding:Binding):OperatorStore&{maintain:ViewerMaintenance} {
 createD1Db(binding as AnyD1Database);
 const maintain:ViewerMaintenance=async(limit,days,conversion,signal,timeoutMs=10000)=>{
  signal.throwIfAborted();
  if(!Number.isSafeInteger(limit)||limit<1||limit>6000||!Number.isInteger(days)||days<31||days>180
   ||typeof conversion!=='boolean'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw Error('Invalid viewer maintenance bound');
  return withD1YouTubeCommit(timeoutMs,async()=>{
   let enabled:number|null=null,present:number|null=null;
   if(conversion) {
    // D1 forbids SQL page-size pragmas. A fresh read receipt admits target DB
    // capacity; CAS below prevents a changed conversion setting bypassing it.
    const check=receipt(await binding.prepare('SELECT enabled FROM public__viewer_retention_state WHERE singleton=1').all(),1,true);
    present=check.results.length;
    const raw=check.results[0]?.enabled;
    if(present&&raw!==0&&raw!==1)throw Error('Invalid viewer conversion state');
    enabled=present?raw as number:null;
    if(enabled===1&&check.meta.size_after>=459000000)throw Error('Viewer maintenance database admission bound');
   }
   signal.throwIfAborted();
   const statements=VIEWER_MAINTENANCE_SQL.map((sql,index)=>index===0?binding.prepare(sql).bind(limit,days,Number(conversion),enabled,present,timeoutMs):binding.prepare(sql));
   const result=await binding.batch(statements);
   if(!Array.isArray(result)||result.length!==statements.length)throw Error('Unknown viewer maintenance outcome; do not retry');
   for(let i=0;i<result.length;i++)receipt(result[i],i===VIEWER_RECEIPT_INDEX?1:0);
   if(encoder.encode(JSON.stringify(result)).byteLength>65536)throw Error('Invalid viewer maintenance receipt size');
   const encoded=receipt(result[VIEWER_RECEIPT_INDEX],1).results[0]?.receipt;
   if(typeof encoded!=='string')throw Error('Missing viewer maintenance result');
   const value=JSON.parse(encoded) as ViewerRetentionReceipt;
   if(value.state==='cycle_complete'&&Object.keys(value).length===1)return value;
   if(value.state!=='ok'||typeof value.streamId!=='string'||!uuid.test(value.streamId))throw Error('Invalid viewer maintenance result');
   for(const key of ['rolled','buckets','expiredRaw','expiredRollups']as const)if(!Number.isSafeInteger(value[key])||value[key]!<0||value[key]!>limit)throw Error('Invalid viewer maintenance count');
   if(value.rolled!+value.expiredRaw!+value.expiredRollups!>limit)throw Error('Viewer maintenance exceeded row admission');
   return value;
  },signal);
 };
 return {
  maintain,
  async prune(days,signal,conversion) {
   return {tiered:true,totals:await runViewerRetentionBatches((limit,remaining)=>maintain(limit,days,conversion,signal,Math.min(10000,Math.floor(remaining))),days,signal)};
  },
  async spans(limit,after,signal) {
   signal.throwIfAborted();if(!Number.isSafeInteger(limit)||limit<1||limit>500)throw Error('Invalid clip span page bound');if(after!==null)after=identity(after);
   const sql=`WITH page AS MATERIALIZED (
    SELECT id,description,duration_seconds,source_platform_video_id FROM public__clip_video
    WHERE span_method IS NULL AND source_platform_video_id IS NOT NULL AND description IS NOT NULL
    AND (? IS NULL OR id>?) ORDER BY id LIMIT ?
   ),costed AS (
    SELECT *,length(CAST(json_object('id',id,'description',description,'duration_seconds',duration_seconds,'source_platform_video_id',source_platform_video_id) AS BLOB))+1 cost FROM page
   ),bounded AS (
    SELECT *,row_number() OVER(ORDER BY id) ordinal,sum(cost) OVER(ORDER BY id) bytes FROM costed
   )SELECT id,CASE WHEN ordinal=1 AND cost>? THEN json_extract('invalid oversized clip description','$') ELSE description END AS description,duration_seconds,source_platform_video_id
    FROM bounded WHERE bytes<=? OR ordinal=1 ORDER BY id`;
   const response=await withD1YouTubeCommit(10000,()=>binding.prepare(sql).bind(after,after,limit,SPAN_PAGE_BYTES,SPAN_PAGE_BYTES).all(),signal);
   const result=receipt(response,limit,true);
   if(encoder.encode(JSON.stringify(result.results)).byteLength>SPAN_PAGE_BYTES+1024)throw Error('Clip span page exceeds byte bound');
   for(const row of result.results)if(typeof row.id!=='string'||!uuid.test(row.id)||typeof row.description!=='string'||typeof row.source_platform_video_id!=='string'
    ||(row.duration_seconds!==null&&(!Number.isInteger(row.duration_seconds)||Number(row.duration_seconds)<0)))throw Error('Invalid clip span row');
   return result.results as unknown as SpanRow[];
  },
  async writeSpan(id,span,signal) {
   signal.throwIfAborted();id=identity(id);
   if(!Number.isInteger(span.startSeconds)||span.startSeconds<0||span.startSeconds>43200
    ||(span.endSeconds!==null&&(!Number.isSafeInteger(span.endSeconds)||span.endSeconds<span.startSeconds))
    ||span.method!=='description-ts'||(span.confidence!==0.6&&span.confidence!==0.9))throw Error('Invalid derived clip span');
   // Source updates only these fields: no timestamp bump and no invented
   // publication/revalidation event. Initial caption-aligned rows are excluded.
   const result=await withD1YouTubeCommit(10000,()=>binding.batch([
    binding.prepare('UPDATE public__clip_video SET source_start_seconds=?,source_end_seconds=?,span_method=?,span_confidence=? WHERE id=?')
     .bind(span.startSeconds,span.endSeconds,span.method,span.confidence,id),
   ]),signal);
   if(!Array.isArray(result)||result.length!==1)throw Error('Unknown clip span outcome; do not retry');
   const r=receipt(result[0],0);if(!Number.isSafeInteger(r.meta.changes)||r.meta.changes!<0||r.meta.changes!>1)throw Error('Unknown clip span write acknowledgement');
  },
 };
}
