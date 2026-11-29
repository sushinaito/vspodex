import type {AnyD1Database} from 'drizzle-orm/d1';
import {WEBSUB_VERIFY_WINDOW_MS,YOUTUBE_WEBSUB_TOPIC_PREFIX} from '../websub';
import {postgresUuidHashSql} from './postgres-uuid-hash';
import {withD1YouTubeCommit} from './youtube-admission';
import {encodeJsonb} from './values';

type Binding=Pick<AnyD1Database,'prepare'>;
export interface WebsubRenewalCandidate {kind:'youtube'|'clips';id:string;platformChannelId:string}
export interface WebsubRenewalOptions {now:Date;renewWindowMs:number;implausibleMs:number}
const clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const iso=(d:Date)=>{
  if(!(d instanceof Date)||!Number.isFinite(d.valueOf())||d.getUTCFullYear()<1||d.getUTCFullYear()>9999)throw new Error('Invalid renewal timestamp');
  return d.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
};
function valid(options:WebsubRenewalOptions):void {
  iso(options?.now);
  for(const ms of [options.renewWindowMs,options.implausibleMs])if(!Number.isSafeInteger(ms)||ms<0||ms>366*86400000)throw new Error('Invalid renewal window');
}
const shifted=(now:string,ms:string)=>`(strftime('%Y-%m-%dT%H:%M:%f',(unixepoch(${now},'subsec')*1000+(${ms}))/1000.0,'unixepoch')||'000Z')`;
function eligible(now:string,cutoff:string,implausible:string,kind:string,topic:string):string {
  const jitter=`((${postgresUuidHashSql('e.id')} & 2147483647) % 600001)`;
  return `(e.websub_expires_at IS NULL OR e.websub_expires_at<${cutoff} OR e.websub_expires_at>${implausible}
    OR NOT EXISTS(SELECT 1 FROM public__websub_subscription s WHERE s.callback_kind=${kind} AND s.platform_channel_id=e.platform_channel_id
      AND s.topic=(${topic}||e.platform_channel_id)))
    AND (e.websub_subscribe_attempted_at IS NULL OR e.websub_subscribe_attempted_at<${shifted(now,`-${WEBSUB_VERIFY_WINDOW_MS}-${jitter}`)})`;
}

/** Read-only candidates, not authority to POST. Keep the original shared50
 * cap, expiring-lease priority, NULL-first fairness and exact PostgreSQL jitter.
 */
export async function selectWebsubRenewals(binding:Binding,options:WebsubRenewalOptions,signal?:AbortSignal):Promise<WebsubRenewalCandidate[]> {
  signal?.throwIfAborted();valid(options);
  const now=iso(options.now),cutoff=iso(new Date(options.now.valueOf()+options.renewWindowMs)),implausible=iso(new Date(options.now.valueOf()+options.implausibleMs));
  const response=await withD1YouTubeCommit(1000,async()=>await binding.prepare(`WITH eligible AS (
    SELECT 'youtube' AS kind,id,platform_channel_id,websub_expires_at,websub_subscribe_attempted_at FROM public__channel_platform_link WHERE platform='youtube'
    UNION ALL SELECT 'clips' AS kind,id,platform_channel_id,websub_expires_at,websub_subscribe_attempted_at FROM public__clip_channel WHERE platform='youtube' AND review_status='approved'
  ) SELECT kind,id,platform_channel_id AS platformChannelId FROM eligible e WHERE ${eligible('?1','?2','?3','e.kind','?4')}
    ORDER BY CASE WHEN e.websub_expires_at>?1 AND e.websub_expires_at<?2 THEN 0 ELSE 1 END,
      CASE WHEN e.websub_expires_at>?1 AND e.websub_expires_at<?2 THEN e.websub_expires_at END ASC NULLS LAST,
      e.websub_subscribe_attempted_at ASC NULLS FIRST,kind,id LIMIT 50`).bind(now,cutoff,implausible,YOUTUBE_WEBSUB_TOPIC_PREFIX).all<WebsubRenewalCandidate>(),signal);
  if(!response.success||!Array.isArray(response.results)||response.results.length>50)throw new Error('Unknown renewal selection');
  return response.results;
}

/** Recheck after queue selection and stamp once before HTTP. A concurrent or
 * changed identity cannot reuse this selection. An uncertain commit spends the
 * retry cooldown but gives no permission to dispatch; never auto-retry it.
 * Only the verified callback may write the actual lease or verified topic.
 */
export async function claimWebsubRenewal(binding:Binding,candidate:WebsubRenewalCandidate,options:WebsubRenewalOptions,signal?:AbortSignal):Promise<boolean> {
  signal?.throwIfAborted();valid(options);
  if(!candidate||!['youtube','clips'].includes(candidate.kind)||!uuid.test(candidate.id)||typeof candidate.platformChannelId!=='string'
    ||!candidate.platformChannelId||new TextEncoder().encode(candidate.platformChannelId).byteLength>4096)throw new Error('Invalid renewal identity');
  encodeJsonb(candidate.platformChannelId);
  const table=candidate.kind==='youtube'?'public__channel_platform_link':'public__clip_channel';
  const response=await withD1YouTubeCommit(1000,async()=>await binding.prepare(`UPDATE ${table} AS e SET websub_subscribe_attempted_at=${clock}
    WHERE e.id=?1 AND e.platform_channel_id=?2 AND e.platform='youtube' ${candidate.kind==='clips'?"AND e.review_status='approved'":''}
      AND ${eligible(clock,shifted(clock,'?3'),shifted(clock,'?4'),`'${candidate.kind}'`,'?5')} RETURNING id`)
    .bind(candidate.id,candidate.platformChannelId,options.renewWindowMs,options.implausibleMs,YOUTUBE_WEBSUB_TOPIC_PREFIX).all<{id:string}>(),signal);
  if(!response.success||!Array.isArray(response.results)||response.results.length>1
    ||(!response.results.length&&response.meta?.changes!==0)||response.results.some((r:{id:string})=>r.id!==candidate.id))throw new Error('Unknown renewal attempt acknowledgement');
  return response.results.length===1;
}
