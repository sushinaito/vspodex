import type {AnyD1Database} from 'drizzle-orm/d1';
import type {PlatformStream} from '@tsukimi/platform';
import type {ExternalLiveClaim,ExternalLiveResult} from '../external-live';
import type {NativeExternalLiveFinisher} from '../external-live-store';
import {encodeJsonb} from './values';
import {withD1YouTubeCommit} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clockMs="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const stamp=(value:Date|null|undefined)=>value==null?null:value.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
const bytes=(s:string)=>new TextEncoder().encode(s).length;
const projected=(s:PlatformStream)=>({video:s.platformVideoId,broadcast:s.broadcastId??null,title:s.title.slice(0,512),thumbnail:s.thumbnailUrl,status:s.status,scheduled:stamp(s.scheduledStartAt),start:stamp(s.actualStartAt),end:stamp(s.actualEndAt),archive:s.hasArchive});

/** One atomic, explicit D1 commit. Unknown acknowledgement never retries: the
 * original lease/revision protects any later caller from repeating its writes. */
export function createD1ExternalLiveFinisher(binding:Binding):NativeExternalLiveFinisher {
 return {externalLiveStorage:'d1',async finish(claim:ExternalLiveClaim,result:ExternalLiveResult){
  const revision=String(claim.revision);
  if(!uuid.test(claim.external_streamer_id)||!uuid.test(claim.lease_token)||!['youtube','twitch'].includes(claim.platform)
   ||typeof claim.account_key!=='string'||!claim.account_key||[...claim.account_key].length>256||typeof claim.viewer_only!=='boolean'
   ||! /^-?\d+$/.test(revision)||BigInt(revision)<-9223372036854775808n||BigInt(revision)>9223372036854775807n
   ||(typeof claim.revision==='number'&&!Number.isSafeInteger(claim.revision)))throw new Error('Invalid external live completion claim');
  let observation:Record<string,unknown>={unavailable:true,deferred:'deferred' in result};
  if(!('unavailable' in result)&&!('deferred' in result)){
   if(!Array.isArray(result.streams)||result.streams.length>200)throw new Error('External live observation exceeds record bound');
   const live=result.streams.filter(s=>s.status==='live'&&!s.isMembersOnly&&s.actualStartAt).sort((a,b)=>b.actualStartAt!.getTime()-a.actualStartAt!.getTime());
   const upcoming=result.streams.filter(s=>s.status==='scheduled'&&!s.isMembersOnly).sort((a,b)=>(a.scheduledStartAt?.getTime()??Infinity)-(b.scheduledStartAt?.getTime()??Infinity));
   const ended=result.streams.filter(s=>s.status==='ended'&&!(claim.platform==='twitch'&&live.some(current=>current.platformVideoId===s.platformVideoId||(current.broadcastId!=null&&current.broadcastId===s.broadcastId))));
   const pick=live[0]??upcoming[0];
   observation={unavailable:false,observed:stamp(result.observedAt),observedMs:result.observedAt.getTime(),liveCount:live.length,liveStart:stamp(live[0]?.actualStartAt),pick:pick?projected(pick):null,ended:ended.slice(0,5).map(projected),archives:ended.filter(s=>s.hasArchive).map(projected)};
  }
  // Capture the entire caller-owned result before dispatch. Description and
  // viewer counts are deliberately absent from this resolver's write contract.
  const request=encodeJsonb({owner:claim.external_streamer_id,platform:claim.platform,account:claim.account_key,token:claim.lease_token,revision,viewer:claim.viewer_only,...observation});
  if(bytes(request)>262144)throw new Error('External live completion exceeds byte bound');
  const requestId=crypto.randomUUID();
  const response=await withD1YouTubeCommit(5000,async()=>await binding.batch([
   binding.prepare('INSERT INTO app_external_live_finish(id,request_id,request) VALUES(1,?,?)').bind(requestId,request),
   binding.prepare('SELECT request_id,wire FROM app_external_live_finish WHERE id=1'),
   binding.prepare(`UPDATE app_external_live_finish SET final_ms=${clockMs} WHERE id=1`),
  ]));
  const row=response[1]?.results?.[0] as {request_id?:string;wire?:string}|undefined;
  if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||response[1]?.results?.length!==1||row?.request_id!==requestId||(row.wire!=='true'&&row.wire!=='false'))throw new Error('Unknown external live completion acknowledgement; do not retry');
  return row.wire==='true';
 },
 /** releaseExternalLive (#1363): each lease under its own token, nothing else
  * written (the cadence trigger acts as on any write). At most 32 claims (a
  * pass claims eight YouTube or 25 Twitch accounts); more are refused before
  * dispatch. An unknown acknowledgement throws: the leases then expire. */
 async release(claims:ExternalLiveClaim[]){
  if(!Array.isArray(claims)||claims.length>32)throw new Error('External live release exceeds its claim bound');
  if(!claims.length)return 0;
  if(claims.some(c=>!c||!uuid.test(c.external_streamer_id)||!uuid.test(c.lease_token)||!['youtube','twitch'].includes(c.platform)))throw new Error('Invalid external live release claim');
  const request=JSON.stringify(claims.map(c=>[c.external_streamer_id,c.platform,c.lease_token]));
  const requestId=crypto.randomUUID();
  const response=await withD1YouTubeCommit(1000,async()=>await binding.batch([
   binding.prepare('INSERT INTO app_external_live_release(id,request_id,request) VALUES(1,?,?)').bind(requestId,request),
   binding.prepare('SELECT request_id,released FROM app_external_live_release WHERE id=1'),
   binding.prepare(`UPDATE app_external_live_release SET final_ms=${clockMs} WHERE id=1`),
  ]));
  const row=response[1]?.results?.[0] as {request_id?:string;released?:unknown}|undefined;
  if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||response[1]?.results?.length!==1||row?.request_id!==requestId
   ||typeof row.released!=='number'||!Number.isSafeInteger(row.released)||row.released<0||row.released>claims.length)throw new Error('Unknown external live release acknowledgement; do not retry');
  return row.released;
 }};
}
