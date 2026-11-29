import type {AnyD1Database} from 'drizzle-orm/d1';
import type {YouTubeAdmissionReceipt} from '@tsukimi/platform';
import {withD1YouTubeCommit,youtubeAdmissionCalendar} from './youtube-admission';
import {encodeJsonb} from './values';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
type Kind='comments'|'host'|'video'|'lookup'|'reverse'|'refresh';
export type YouTubeFeaturePermit=YouTubeAdmissionReceipt&{mode:string;generation:number};
export type YouTubeCommentsClaim={state:'ok';permit:YouTubeFeaturePermit}|{state:'limited'|'unavailable'}|null;
export interface WatchYouTubeWork {id:string;video_id:string;channel_id:string;checked_at:string}
export type WatchYouTubeClaim={permit:YouTubeFeaturePermit;work:WatchYouTubeWork[]}|null;
interface Feature {kind:Kind;key?:string;limit?:number;video?:string;host?:string;reverseKind?:'search'|'ordinary';platform?:'youtube'|'twitch';units?:number;viewer?:boolean}
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const videoId=/^[A-Za-z0-9_-]{11}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function valid(input:Feature):boolean {
  if(input.kind==='refresh')return typeof input.viewer==='boolean'&&((input.platform==='youtube'&&(input.units===1||input.units===4))||(input.platform==='twitch'&&input.units===4));
  if(input.kind==='lookup')return true;
  if(typeof input.key!=='string'||[...input.key].length!==6||!Number.isInteger(input.limit)||input.limit!<=0||input.limit!>60000)return false;
  if(input.kind==='comments'||input.kind==='video')return typeof input.video==='string'&&videoId.test(input.video);
  if(input.kind==='host')return typeof input.host==='string'&&uuid.test(input.host);
  return input.reverseKind==='search'||input.reverseKind==='ordinary';
}

/** Feature eligibility/cooldown, its private allowance and shared YouTube debit
 * commit together. The named SQL denial aborts the complete batch, corresponding
 * to the source YT001 subtransaction rollback. All other uncertain outcomes
 * propagate, with no retry, refund or dispatch authority.
 */
async function executeFeature(binding:Binding,input:Feature,signal?:AbortSignal,budgetMs=1000):Promise<unknown> {
  signal?.throwIfAborted();
  const request=encodeJsonb({...input,host:input.host?.toLowerCase(),valid:valid(input),calendar:youtubeAdmissionCalendar()});
  if(new TextEncoder().encode(request).byteLength>2048)throw new Error('Feature command exceeds 2 KiB');
  let response:Array<{success:boolean;results:unknown[]}>;
  try{
    response=await withD1YouTubeCommit(budgetMs,async()=>await binding.batch([
      binding.prepare('INSERT INTO app_youtube_feature(id,request) VALUES(1,?)').bind(request),
      binding.prepare('SELECT wire FROM app_youtube_feature WHERE id=1'),
      binding.prepare(`UPDATE app_youtube_feature SET final_ms=${clockSQL} WHERE id=1`),
    ]) as Array<{success:boolean;results:unknown[]}>,signal);
  }catch(error){
    if(error instanceof Error&&/^D1_ERROR: app_youtube_feature_shared_denied: SQLITE_CONSTRAINT(?: |$)/.test(error.message))return null;
    throw error;
  }
  if(response.length!==3||response.some(r=>!r.success))throw new Error('Unknown feature claim; do not dispatch or retry');
  const rows=response[1]?.results as Array<{wire:string|null}>;
  if(!Array.isArray(rows)||rows.length!==1||(rows[0]!.wire!==null&&typeof rows[0]!.wire!=='string'))throw new Error('Missing feature acknowledgement; do not dispatch or retry');
  return rows[0]!.wire===null?null:JSON.parse(rows[0]!.wire);
}

export async function reserveYouTubeComments(binding:Binding,video:string,key:string,limit:number,signal?:AbortSignal):Promise<YouTubeCommentsClaim> {
  const result=await executeFeature(binding,{kind:'comments',video,key,limit},signal) as YouTubeCommentsClaim;
  if(result!==null&&!['ok','limited','unavailable'].includes(result?.state))throw new Error('Invalid comments claim');
  return result;
}
export async function claimWatchYouTubeStatus(binding:Binding,host:string,key:string,limit:number,signal?:AbortSignal):Promise<WatchYouTubeClaim> {
  return watchResult(await executeFeature(binding,{kind:'host',host,key,limit},signal));
}
export async function claimWatchYouTubeVideoStatus(binding:Binding,video:string,key:string,limit:number,signal?:AbortSignal):Promise<WatchYouTubeClaim> {
  return watchResult(await executeFeature(binding,{kind:'video',video,key,limit},signal));
}
function watchResult(value:unknown):WatchYouTubeClaim {
  const result=value as WatchYouTubeClaim;
  if(result!==null&&(!Array.isArray(result?.work)||result.work.length<1||result.work.length>24||!result.permit))throw new Error('Invalid watched-video claim');
  return result;
}
/** The existing cache-only lookup allowance is independent of provider pause. It admits no YouTube request, so
 * it has no tight commit window: 5 s, since at 1 s the Render to D1 round trip timed it out, an unknown outcome
 * that latched every reviewer write. Reservations that admit a YouTube request keep 1 s. */
export async function reserveReverseLookup(binding:Binding,signal?:AbortSignal):Promise<boolean> {
  const result=await executeFeature(binding,{kind:'lookup'},signal,5000);
  if(typeof result!=='boolean')throw new Error('Invalid reverse lookup acknowledgement');return result;
}
export async function reserveReverseYouTube(binding:Binding,kind:'search'|'ordinary',key:string,limit:number,signal?:AbortSignal):Promise<YouTubeFeaturePermit|null> {
  return await executeFeature(binding,{kind:'reverse',reverseKind:kind,key,limit},signal) as YouTubeFeaturePermit|null;
}
/** Reservation only: the normal provider client still requires its independent
 * per-attempt YouTube permit. viewer must come from trusted persisted priority,
 * never directly from a visitor-supplied option.
 */
export async function reserveExternalRefresh(binding:Binding,platform:'youtube'|'twitch',units:number,viewer:boolean,signal?:AbortSignal):Promise<boolean> {
  const result=await executeFeature(binding,{kind:'refresh',platform,units,viewer},signal);
  if(typeof result!=='boolean')throw new Error('Invalid refresh reservation acknowledgement');return result;
}
