import type {AnyD1Database} from 'drizzle-orm/d1';
import {encodeJsonb} from './values';
import {normalizeReviewTimestamp} from './cursor-event';
import {withD1YouTubeCommit} from './youtube-admission';
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
const uuid=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(v:unknown,keys:string):v is Record<string,unknown>=>plain(v)&&Object.keys(v).sort().join(',')===keys;

/** A supplied verified observation is one atomic write, never a provider poll. */
export async function publishD1CorrectionTwitch(binding:Binding,input:Record<string,unknown>,signal?:AbortSignal):Promise<Record<string,unknown>> {
  const args=JSON.parse(encodeJsonb(input)) as Record<string,unknown>;
  for(const key of ['stream_id','external_streamer_id']){if(typeof args[key]!=='string')throw new Error('Invalid Twitch identity');args[key]=(args[key] as string).toLowerCase();if(!uuid(args[key]))throw new Error('Invalid Twitch identity');}
  args.started_js_ms=Date.parse(args.started_at as string);
  for(const key of ['started_at','observed_at','expected_updated_at'])args[key]=normalizeReviewTimestamp(args[key]);
  if(!Number.isSafeInteger(args.started_js_ms)||!args.started_at||!args.observed_at||typeof args.host_revision!=='string'||!/^[a-f0-9]{32}$/.test(args.host_revision)||typeof args.handle!=='string'||!/^[A-Za-z0-9_]{1,25}$/.test(args.handle)||!['broadcast_id','broadcaster_id'].every(key=>typeof args[key]==='string'&&/^[0-9]{1,32}$/.test(args[key] as string)))throw new Error('Invalid Twitch evidence');
  const request=JSON.stringify(args);if(bytes(request)>16384)throw new Error('Twitch correction exceeds16KiB');signal?.throwIfAborted();
  try {
    const result=await withD1YouTubeCommit(3000,()=>binding.batch([
      binding.prepare("INSERT INTO app_correction_twitch(id,request,started_ms)VALUES(1,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(request),
      binding.prepare('SELECT wire FROM app_correction_twitch WHERE id=1'),
      binding.prepare("UPDATE app_correction_twitch SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
    ]),signal);
    if(!Array.isArray(result)||result.length!==3||bytes(JSON.stringify(result))>4096||result.some(r=>!r||r.success!==true||!Array.isArray(r.results)||!Number.isSafeInteger(r.meta?.changes)||r.meta.changes<0))throw new Error('Invalid Twitch correction receipt');
    const rows=result[1]!.results as {wire?:unknown}[];if(rows.length!==1||typeof rows[0]!.wire!=='string')throw new Error('Missing Twitch correction receipt');
    const value:unknown=JSON.parse(rows[0]!.wire);if(!plain(value)||bytes(rows[0]!.wire)>2048)throw new Error('Invalid Twitch correction outcome');
    if(exact(value,'changed,status')&&value.changed===0&&['out_of_scope','stale','invalid_live_evidence','stale_or_ineligible'].includes(value.status as string))return value;
    if(exact(value,'changed,live_page,status')&&['applied','unchanged'].includes(value.status as string)&&value.changed===(value.status==='applied'?1:0)){
      const page=value.live_page;if(exact(page,'id,platform_video_id,status,watch_path')&&uuid(page.id)&&typeof page.platform_video_id==='string'&&/^[0-9]{1,32}$/.test(page.platform_video_id)&&page.status==='live'&&page.watch_path==='/watch/twitch/'+page.platform_video_id&&(value.status!=='applied'||page.platform_video_id===args.broadcast_id))return value;
    }
    throw new Error('Unknown Twitch correction outcome');
  }catch(cause){throw new Error('Twitch correction rejected or unknown; verify state before any later attempt',{cause});}
}
