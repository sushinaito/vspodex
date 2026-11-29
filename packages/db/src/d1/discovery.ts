import type {AnyD1Database} from 'drizzle-orm/d1';
import {discoverySelectSql,discoveryScopeSql,discoveryNamesSql,discoveryReadSql,discoveryIdentitiesSql} from './discovery-sql.mjs';
import {withD1YouTubeCommit} from './youtube-admission';
import {encodeJsonb} from './values';
import {titleObservationHash} from './title-observation';
import {validateCursorEvidenceScope} from './cursor-evidence';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
type Peer={videoId:string;title:string;observedAt:string;streamId:string;platform:string;rawName:string;
 titleObservedAt:string|null;identityUnambiguous:boolean;hostAliasUnambiguous:boolean[];
 titleTruncated:boolean;start:string|null;end:string|null;status:string;sameSession:boolean};
export type D1DiscoveryIdentity={id:string;name:string;youtube:string|null;peer?:Peer[]};
export type D1DiscoveryBundle={host:{id:string;videoId:string;title:string;revision:string;aliases:string[];start:string;startKind:'actual'|'scheduled';end:string|null;status:string;observedAt:string};candidates:{identity:D1DiscoveryIdentity;platform:'youtube'|'twitch';peer:Peer[];video:{id:string;channelId:string|null;title:string;description:string;descriptionEdges:{leftClipped:boolean;rightClipped:boolean};start:string;startKind:'actual'|'scheduled';end:string|null;status:string;observedAt:string;public:boolean}}[];suspects:D1DiscoveryIdentity[];truncated:boolean;observedAt:string};
const bytes=(v:string)=>new TextEncoder().encode(v).byteLength;
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
const object=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&[...v].length<=max&&!v.includes('\0')&&!/[\uD800-\uDFFF]/u.test(v);
const time=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\+00:00$/.test(v)&&Number.isFinite(Date.parse(v));
const nullableTime=(v:unknown)=>v===null||time(v);
const peer=(p:unknown):p is Peer[]=>Array.isArray(p)&&p.length<=2&&p.every(x=>object(x)&&text(x.videoId,64)&&text(x.title,256)&&time(x.observedAt)
 &&uuid(x.streamId)&&['youtube','twitch'].includes(x.platform)&&text(x.rawName,40)&&nullableTime(x.titleObservedAt)
 &&nullableTime(x.start)&&nullableTime(x.end)&&['live','scheduled','ended'].includes(x.status)
 &&typeof x.identityUnambiguous==='boolean'&&typeof x.titleTruncated==='boolean'&&typeof x.sameSession==='boolean'
 &&Array.isArray(x.hostAliasUnambiguous)&&x.hostAliasUnambiguous.length<=8&&x.hostAliasUnambiguous.every(v=>typeof v==='boolean'));
const identity=(v:unknown,max=64):v is D1DiscoveryIdentity=>object(v)&&uuid(v.id)&&text(v.name,max)&&(v.youtube===null||text(v.youtube,64))&&(v.peer===undefined||peer(v.peer));
function bundle(v:unknown):v is D1DiscoveryBundle {
 if(!object(v)||!object(v.host)||!Array.isArray(v.candidates)||v.candidates.length>11||!Array.isArray(v.suspects)||v.suspects.length>2||!v.suspects.every(x=>identity(x))||typeof v.truncated!=='boolean'||!time(v.observedAt))return false;
 const h=v.host;if(!uuid(h.id)||!text(h.videoId,64)||!text(h.title,256)||typeof h.revision!=='string'||!/^[a-f0-9]{32}$/.test(h.revision)||!Array.isArray(h.aliases)||h.aliases.length>8||!h.aliases.every(x=>text(x,40)&&[...x].length>=2)||!time(h.start)||!nullableTime(h.end)||!time(h.observedAt)||!['actual','scheduled'].includes(h.startKind)||!['live','scheduled','ended'].includes(h.status))return false;
 return v.candidates.every(c=>{if(!object(c)||!identity(c.identity)||!['youtube','twitch'].includes(c.platform)||!peer(c.peer)||!object(c.video))return false;const x=c.video;return text(x.id,64)&&(x.channelId===null||text(x.channelId,64))&&text(x.title,256)&&text(x.description,384)&&object(x.descriptionEdges)&&typeof x.descriptionEdges.leftClipped==='boolean'&&typeof x.descriptionEdges.rightClipped==='boolean'&&time(x.start)&&nullableTime(x.end)&&time(x.observedAt)&&text(x.status,40)&&['actual','scheduled'].includes(x.startKind)&&x.public===true;});
}

/** Hash only the at-most-seven selected titles from the same atomic snapshot.
 * The private projection has the existing512KiB snapshot ceiling. Strip it
 * before applying the exact source JSONB public-output fence or returning data.
 */
function finishBundle(value:unknown,pair:boolean):D1DiscoveryBundle|null {
 if(value===null)return null;
 if(!object(value)||value._pair!==pair||!Array.isArray(value._titles)||value._titles.length>7)throw Error('Invalid discovery snapshot');
 const sources=value._titles;
 delete value._titles;delete value._pair;delete value._keys;delete value._bindings;delete value._hostChannel;
 if(!bundle(value))throw Error('Invalid discovery snapshot');
 const titles=new Map<string,{title:string;hash:string|null}>();
 for(const row of sources){
  if(!object(row)||!uuid(row.id)||titles.has(row.id)||!text(row.title,524288)||(row.hash!==null&&typeof row.hash!=='string'))throw Error('Invalid discovery title provenance');
  titles.set(row.id,{title:row.title,hash:row.hash});
 }
 for(const owner of [...value.suspects,...value.candidates])for(const p of owner.peer??[]){
  const title=titles.get(p.streamId);if(!title||p.hostAliasUnambiguous.length!==value.host.aliases.length)throw Error('Missing discovery title provenance');
  if(title.hash!==titleObservationHash(title.title))p.titleObservedAt=null;
 }
 const size=bytes(encodeJsonb(value));
 if(pair)return size<=4096?value:null;
 if(size>24000){value.candidates=[];value.truncated=true;}
 if(bytes(encodeJsonb(value))>24000)throw Error('Discovery public payload exceeds24000bytes');
 return value;
}

/** Native-only atomic snapshot. A bounded private row is created and removed
 * in the same batch; no application rows change and no descriptions are exported. */
export function createD1DiscoveryReaders(binding:Binding) {
 if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw Error('Native discovery binding required');
 // budgetMs: the client deadline. The staged find_collaborators read gets 10 s: at 3 s the Render to D1 round trip
 // timed it out, an unknown outcome that latched every reviewer write (the bridge allows 30 s, the service 20 s).
 const read=async(sql:string,args:Record<string,unknown>,limit:number,signal?:AbortSignal,budgetMs=3000):Promise<unknown>=>{
  const request=encodeJsonb(args);if(bytes(request)>16384)throw Error('Discovery request exceeds16KiB');signal?.throwIfAborted();
  try{
   const staged=sql===discoveryReadSql,statements=staged?[binding.prepare(discoverySelectSql).bind(request),binding.prepare(discoveryScopeSql),binding.prepare(discoveryNamesSql),binding.prepare(discoveryReadSql).bind(request),binding.prepare('DELETE FROM app_discovery_snapshot WHERE id=1')]:[binding.prepare(sql).bind(request)];
   const receipt=await withD1YouTubeCommit(budgetMs,()=>binding.batch(statements),signal);
   if(!Array.isArray(receipt))throw Error('Invalid discovery receipt');
   const result=receipt[staged?3:0];
   if(!Array.isArray(receipt)||receipt.length!==statements.length||receipt.some(r=>r?.success!==true)||!Array.isArray(result?.results)||result.results.length!==1||result.meta?.rows_written!==0||bytes(JSON.stringify(receipt))>2*limit+4096)throw Error('Invalid discovery receipt');
   const row=result.results[0] as {wire:unknown;profile:unknown;authorized?:unknown};if(row.profile!==1)throw Error('Discovery profile unavailable');
   if(staged&&row.authorized!==1)throw Error('Discovery ownership unavailable');
   if(row.wire===null)return null;if(typeof row.wire!=='string'||bytes(row.wire)>limit)throw Error('Invalid discovery payload');
   return JSON.parse(row.wire);
  }catch(cause){throw new Error('Discovery read rejected or unknown',{cause});}
 };
 return {async read(streamId:string,suspects:string[],signal?:AbortSignal):Promise<D1DiscoveryBundle|null>{
  if(!uuid(streamId)||!Array.isArray(suspects)||suspects.length>2||!suspects.every(uuid))throw Error('Invalid discovery scope');
  const value=await read(discoveryReadSql,{stream_id:streamId.toLowerCase(),suspects:suspects.map(x=>x.toLowerCase()),peer_id:null},524288,signal,10000);
  return finishBundle(value,false);
 },async peer(streamId:string,externalId:string,peerId:string,signal?:AbortSignal,owner?:{batch_id:string;owner_id:string}):Promise<D1DiscoveryBundle|null>{
  if(!uuid(streamId)||!uuid(externalId)||!uuid(peerId))throw Error('Invalid party recheck scope');
  if(owner!==undefined)validateCursorEvidenceScope({...owner,stream_id:streamId},'cursor_batch_reviewer');
  const value=await read(discoveryReadSql,{stream_id:streamId.toLowerCase(),suspects:[externalId.toLowerCase()],peer_id:peerId.toLowerCase(),batch_id:owner?.batch_id??null,owner_id:owner?.owner_id??null},524288,signal,10000);
  return finishBundle(value,true);
 },async identities(channels:string[],hostId:string,signal?:AbortSignal):Promise<D1DiscoveryIdentity[]>{
  if(!uuid(hostId)||!Array.isArray(channels)||!channels.slice(0,50).every(x=>text(x,16384)))throw Error('Invalid discovery identities');signal?.throwIfAborted();if(!channels.length)return [];
  const value=await read(discoveryIdentitiesSql,{stream_id:hostId.toLowerCase(),channels:channels.slice(0,50)},10000,signal);
  if(!Array.isArray(value)||value.length>50||!value.every(x=>identity(x,32)))throw Error('Invalid discovery identities');return value;
 }};
}
