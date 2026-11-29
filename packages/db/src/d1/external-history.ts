import type {AnyD1Database} from 'drizzle-orm/d1';
import type {ExternalHistoryClaim,ExternalHistoryResult,NativeExternalHistory} from '../external-live-store';
import {withD1YouTubeCommit} from './youtube-admission';
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const stamp=(d:Date)=>d.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const timestamp=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
const video=/^[A-Za-z0-9_-]{11}$/;
/** Claim and final evidence each commit in one bounded atomic command. A lost
 * acknowledgement cannot authorize a request or retry an unknown write. */
export function createD1ExternalHistoryStore(binding:Binding):NativeExternalHistory {
 async function command(request:Record<string,unknown>):Promise<unknown>{
  const requestId=crypto.randomUUID(),wire=JSON.stringify(request);
  if(new TextEncoder().encode(wire).length>4096)throw Error('History command exceeds byte bound');
  const out=await withD1YouTubeCommit(1000,async()=>await binding.batch([
   binding.prepare('INSERT INTO app_external_history(id,request_id,request) VALUES(1,?,?)').bind(requestId,wire),
   binding.prepare('SELECT request_id,wire FROM app_external_history WHERE id=1'),
   binding.prepare("UPDATE app_external_history SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
  ]));
  const row=out[1]?.results?.[0] as {request_id?:string;wire?:string}|undefined;
  if(out.length!==3||out.some((r:{success:boolean})=>!r.success)||out[1]?.results?.length!==1||row?.request_id!==requestId||typeof row.wire!=='string'||new TextEncoder().encode(row.wire).length>65536)throw Error('Unknown history acknowledgement; retain cooldown and do not retry');
  return JSON.parse(row.wire) as unknown;
 }
 return{externalLiveStorage:'d1',async claimHistory(){
  const rows=await command({kind:'claim'});
  if(!Array.isArray(rows)||rows.length>24)throw Error('Invalid history claim acknowledgement');
  const seen=new Set<string>();
  for(const row of rows as ExternalHistoryClaim[]){if(!row||!uuid.test(row.id)||!video.test(row.platform_video_id)||(row.channel_id!==null&&typeof row.channel_id!=='string')||typeof row.lease!=='string'||!timestamp.test(row.lease)||seen.has(row.id))throw Error('Invalid history claim acknowledgement');seen.add(row.id);}
  return rows as ExternalHistoryClaim[];
 },async finishHistory(claim:ExternalHistoryClaim,result:ExternalHistoryResult){
  if(!uuid.test(claim.id)||typeof claim.channel_id!=='string'||!/^UC[A-Za-z0-9_-]{22}$/.test(claim.channel_id)||!timestamp.test(claim.lease)||!['live','ended'].includes(result.status))throw Error('Invalid history completion');
  if(await command({kind:'finish',id:claim.id,channel:claim.channel_id,lease:claim.lease,status:result.status,start:stamp(result.actualStartAt),end:result.actualEndAt?stamp(result.actualEndAt):null})!==true)throw Error('Unknown history completion acknowledgement');
 }};
}
