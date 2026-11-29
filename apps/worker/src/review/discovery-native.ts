import {admissionStartedAt,resolveYouTubeDailyQuotaLimit,YouTubeDispatchAuthorization,YouTubeClient} from '@tsukimi/platform';
import {createD1DiscoveryReaders,reserveReverseLookup,reserveReverseYouTube} from '@tsukimi/db/d1';
import {createDiscoveryService} from './discovery';
export interface NativeDiscoveryOptions {enabled?:boolean;key?:string;dailyLimit?:number;now?:()=>number}
export function nativeDiscoveryOptions(options:NativeDiscoveryOptions={}) {
 const key=options.key??(process.env.YOUTUBE_API_KEYS??'').split(',')[0]?.trim();
 return {...options,key,enabled:(options.enabled??process.env.REVERSE_COLLAB_YOUTUBE_ENABLED==='1')&&!!key,dailyLimit:Math.min(60_000, options.dailyLimit??resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT))};
}
/** Explicit native composition. It shares the original service and real provider
 * adapter, including cache/coalescing and per-invocation provider limits.
 */
export function createNativeDiscovery(binding:Parameters<typeof createD1DiscoveryReaders>[0],options:NativeDiscoveryOptions={}) {
 const {key,enabled,dailyLimit,now}=nativeDiscoveryOptions(options),reader=createD1DiscoveryReaders(binding);
 return createDiscoveryService({...reader,now,reserve:async kind=>{
  if(kind==='lookup')return reserveReverseLookup(binding);
  const started=admissionStartedAt(),permit=await reserveReverseYouTube(binding,kind,key!.slice(-6),dailyLimit);
  return permit?new YouTubeDispatchAuthorization(permit,started):false;
 },...(enabled?{request:async(endpoint:string,params:Record<string,string>,signal:AbortSignal,authorization?:boolean|YouTubeDispatchAuthorization)=>{
  if(!(authorization instanceof YouTubeDispatchAuthorization))throw Error('provider admission missing');
  const client=new YouTubeClient({apiKeys:[key!],requireAdmission:true,requestTimeoutMs:6000,maxResponseBytes:1024*1024});
  const operation=endpoint==='search'?'search.list':endpoint==='channels'?'channels.list':endpoint==='playlistItems'?'playlistItems.list':'videos.list';
  return client.callJson(client.buildUrl('/'+endpoint,params),operation,signal,authorization);
 }}:{})});
}
