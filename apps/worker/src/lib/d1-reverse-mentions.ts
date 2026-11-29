import type {AnyD1Database} from 'drizzle-orm/d1';
import {POSTGRES_TEXT_PROFILE,withD1YouTubeCommit,assertPostgresMatchText} from '@tsukimi/db/d1';
import {buildHostTokens,planReverseMentionPairs,reverseMentionPairKey,type HostTokens,type LiveStreamRow,type ReverseMentionResult} from './link-reverse-mentions';
import {createD1CollaboratorMaintenanceStore} from './d1-collaborator-maintenance';
import {linkKnownExternalMentions} from './link-known-external-mentions';
import type {NativeReverseMentionStore} from './reverse-mention-store';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
type Candidate={candidateCount:number;id:string;channelId:string;hostSlug:string;hostName:string;textHash:string;anchorEpoch:string;format:string|null;title:string|null;description:string|null};
type Snapshot={generation:string;revision:number;rows:Candidate[]};
type RosterRow={channelId:string;slug:string;displayName:string;aliases:Array<string|null>|null;platform:string|null;platformChannelId:string|null;platformHandle:string|null};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bytes=(s:string)=>new TextEncoder().encode(s).length,TEXT_BYTES=96*1024;
const count=(from:string,n:number)=>'(SELECT count(*) FROM(SELECT 1 FROM '+from+' LIMIT '+(n+1)+'))>'+n;
const rosterFilter="public__channel c WHERE c.is_active=1 AND c.review_status='approved'";
const rosterSql='SELECT CASE WHEN '+count(rosterFilter,512)+' OR '+count("public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id WHERE c.is_active=1 AND c.review_status='approved'",2048)+
 " THEN json_object('overflow',1) ELSE json((SELECT json_group_array(json_object('channelId',c.id,'slug',c.slug,'displayName',c.display_name,'aliases',json(c.aliases),'platform',l.platform,'platformChannelId',l.platform_channel_id,'platformHandle',l.platform_handle)) FROM public__channel c LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id WHERE c.is_active=1 AND c.review_status='approved')) END value";
const cached="json_extract((SELECT hashes FROM known),'$.'||id)=text_hash";
const candidateSql="WITH known(hashes) AS(SELECT json(?)),eligible AS(SELECT *,count(*) OVER() candidate_count FROM app_reverse_candidate),"+
 "candidates AS(SELECT * FROM eligible WHERE length(CAST(title AS BLOB))+length(CAST(coalesce(description,'') AS BLOB))<=98304 ORDER BY (status='live') DESC,scheduled_start_at NULLS FIRST,id LIMIT 250),"+
 "sized AS(SELECT *,sum(CASE WHEN "+cached+" THEN 0 ELSE length(CAST(title AS BLOB))+length(CAST(coalesce(description,'') AS BLOB)) END) OVER(ORDER BY id) transfer_bytes FROM candidates),"+
 "rows AS(SELECT json_object('candidateCount',candidate_count,'id',id,'channelId',channel_id,'hostSlug',host_slug,'hostName',host_name,'textHash',text_hash,'anchorEpoch',anchor_epoch,'format',(SELECT stream_type||':'||coalesce(game_canonical,'') FROM public__stream_classification WHERE stream_id=sized.id),'title',CASE WHEN "+cached+" OR transfer_bytes>98304 THEN NULL ELSE title END,'description',CASE WHEN "+cached+" OR transfer_bytes>98304 THEN NULL ELSE description END) item FROM sized ORDER BY id) "+
 "SELECT json_object('generation',generation,'revision',candidate_revision,'rows',json((SELECT json_group_array(json(item)) FROM rows))) value FROM app_reverse_revision WHERE id=1";
function assertRevision(input:unknown):asserts input is {generation:string;revision:number}{
 const r=input as {generation:string;revision:number};
 if(!r||!uuid.test(r.generation)||!Number.isSafeInteger(r.revision)||r.revision<0)throw Error('Invalid reverse mention revision acknowledgement');
}
function assertCandidates(input:unknown):asserts input is Snapshot{
 assertRevision(input);const s=input as Snapshot;
 if(!Array.isArray(s.rows)||s.rows.length>250)throw Error('Reverse mention candidate bound');
 const ids=new Set<string>();
 for(const row of s.rows){
  if(!uuid.test(row.id)||ids.has(row.id)||!uuid.test(row.channelId)||!uuid.test(row.textHash)||!Number.isSafeInteger(row.candidateCount)||row.candidateCount<s.rows.length||typeof row.anchorEpoch!=='string'||!Number.isSafeInteger(Number(row.anchorEpoch)))throw Error('Invalid reverse mention candidate');
  ids.add(row.id);
  for(const v of [row.hostSlug,row.hostName])assertPostgresMatchText(v);
  for(const v of [row.format,row.title,row.description])if(v!==null&&typeof v!=='string')throw Error('Invalid reverse mention text');
 }
}
const skipped=():ReverseMentionResult=>({scanned:0,skipped:true,linked:0,unlinked:0,eventsAttached:0});
/** Inactive explicit store. Its caches and text allowance never leak across a
 * database/store boundary. Every uncertain batch is retained and not retried. */
export function createD1ReverseMentionStore(binding:Binding,options:{textProfile:string}):NativeReverseMentionStore{
 if(options.textProfile!==POSTGRES_TEXT_PROFILE.id)throw Error('Unverified reverse mention text profile');
 const maintenance=createD1CollaboratorMaintenanceStore(binding,options);
 const textCache=new Map<string,{hash:string;title:string;description:string|null}>();
 let lastDigest:string|null=null,tokenCache:{until:number;tokens:HostTokens[]}|undefined,allowance=3*TEXT_BYTES,refilledAt=Date.now();
 async function read(sql:string,params:string[],cap:number):Promise<unknown>{
  const out=await withD1YouTubeCommit(5000,async()=>binding.prepare('WITH payload AS MATERIALIZED('+sql+') SELECT length(CAST(value AS BLOB)) bytes,CASE WHEN length(CAST(value AS BLOB))<=? THEN value END wire FROM payload WHERE EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?)').bind(...params,cap,options.textProfile).all());
  const row=out.results?.[0] as {bytes?:number;wire?:string}|undefined;
  if(!out.success||out.results?.length!==1||typeof row?.wire!=='string'||row.bytes!==bytes(row.wire)||row.bytes>cap)throw Error('Reverse mention read bound/acknowledgement');
  return JSON.parse(row.wire) as unknown;
 }
 async function loadHostTokens():Promise<HostTokens[]>{
  const value=await read(rosterSql,[],1048576);
  if(!Array.isArray(value)||value.length>2560)throw Error('Reverse mention host roster bound');
  const rows=value as RosterRow[];
  for(const row of rows){
   if(!uuid.test(row.channelId)||(row.aliases!==null&&(!Array.isArray(row.aliases)||row.aliases.some(v=>v!==null&&typeof v!=='string'))))throw Error('Invalid host token row');
   for(const v of [row.slug,row.displayName,...(row.aliases??[]),row.platform,row.platformChannelId,row.platformHandle])if(v!==null)assertPostgresMatchText(v);
  }
  return buildHostTokens(rows.map(row=>({...row,aliases:row.aliases?.map(v=>v??'NULL')??null})));
 }
 async function commit(snapshot:Snapshot,streams:LiveStreamRow[],tokens:HostTokens[],completeCoverage:boolean){
  const plan=planReverseMentionPairs(streams,tokens),channels=[...new Set(streams.map(s=>s.channelId))],byChannel=new Map(tokens.map(t=>[t.channelId,t]));
  const indexes=new Map(streams.map((s,i)=>[s.id,i]));
  const matrix=(pairs:Set<string>)=>streams.map(s=>channels.map(c=>pairs.has(reverseMentionPairKey(s.id,c))?'1':'0').join('')).join('');
  const input={profile:options.textProfile,generation:snapshot.generation,revision:snapshot.revision,completeCoverage:Number(completeCoverage),channels,
   streams:streams.map(s=>({id:s.id,channelId:s.channelId,name:byChannel.get(s.channelId)?.displayName??null,slug:byChannel.get(s.channelId)?.slug??null})),
   actions:plan.actions.map(a=>[indexes.get(a.target.id),indexes.get(a.source.id),Number(a.writeTarget)]),evaluated:matrix(plan.evaluatedPairs),intended:matrix(plan.intendedPairs)};
  const request=JSON.stringify(input),requestId=crypto.randomUUID();
  if(bytes(request)>1048576||input.actions.length>62500)throw Error('Reverse mention mutation plan bound');
  const out=await withD1YouTubeCommit(5000,async()=>binding.batch([
   binding.prepare('INSERT INTO app_reverse_operation(id,request_id,request)VALUES(1,?,?)').bind(requestId,request),
   binding.prepare('SELECT request_id,linked,unlinked,attached FROM app_reverse_operation WHERE id=1'),
   binding.prepare("UPDATE app_reverse_operation SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
  ]));
  const row=out[1]?.results?.[0] as {request_id?:string;linked?:number;unlinked?:number;attached?:number}|undefined;
  if(out.length!==3||out.some((v:{success:boolean})=>!v.success)||out[1]?.results?.length!==1||row?.request_id!==requestId||bytes(JSON.stringify(out[1].results))>16384||[row.linked,row.unlinked,row.attached].some(v=>!Number.isSafeInteger(v)||v!<0)||row.linked!>125000||row.attached!>250)throw Error('Unknown reverse mention acknowledgement; do not retry');
  return {linked:row.linked!,unlinked:row.unlinked!,eventsAttached:row.attached!};
 }
 async function run():Promise<ReverseMentionResult>{
  const revision=await read("SELECT json_object('generation',generation,'revision',candidate_revision) value FROM app_reverse_revision WHERE id=1",[],1024);
  assertRevision(revision);const digest=revision.generation+':'+revision.revision;
  if(digest===lastDigest&&tokenCache&&tokenCache.until>Date.now())return skipped();
  const now=Date.now();allowance=Math.min(3*TEXT_BYTES,allowance+Math.max(0,now-refilledAt)*TEXT_BYTES/180000);refilledAt=now;
  if(allowance<TEXT_BYTES)return skipped();allowance-=TEXT_BYTES;
  const known=JSON.stringify(Object.fromEntries([...textCache].map(([id,v])=>[id,v.hash])));
  const value=await read(candidateSql,[known],262144);assertCandidates(value);
  const rows=value.rows;allowance+=TEXT_BYTES-bytes(JSON.stringify(rows));
  let incomplete=false;
  const hydrated=rows.flatMap(row=>{
   const old=textCache.get(row.id);
   if(row.title===null){if(old&&old.hash===row.textHash)return [{...row,...old}];incomplete=true;return [];}
   textCache.set(row.id,{hash:row.textHash,title:row.title,description:row.description});return [{...row,title:row.title}];
  });
  const present=new Set(rows.map(row=>row.id));for(const id of textCache.keys())if(!present.has(id))textCache.delete(id);
  if(incomplete)return skipped();
  const completeCoverage=rows.every(row=>row.candidateCount===rows.length);
  const externalLinked=await linkKnownExternalMentions(store,hydrated);
  if(rows.length<2){
   if(!tokenCache||tokenCache.until<=Date.now())tokenCache={tokens:[],until:Date.now()+300000};
   lastDigest=digest;return {scanned:rows.length,linked:externalLinked,unlinked:0,eventsAttached:0};
  }
  const streams=hydrated.map(row=>({id:row.id,channelId:row.channelId,title:row.title,description:row.description,anchorEpoch:Number(row.anchorEpoch),format:row.format}));
  if(!tokenCache||tokenCache.until<=Date.now()||streams.some(s=>!tokenCache!.tokens.some(t=>t.channelId===s.channelId)))tokenCache={tokens:await loadHostTokens(),until:Date.now()+300000};
  const result=await commit(value,streams,tokenCache.tokens,completeCoverage);lastDigest=digest;
  return {scanned:streams.length,linked:externalLinked+result.linked,unlinked:result.unlinked,eventsAttached:result.eventsAttached};
 }
 const store:NativeReverseMentionStore={...maintenance,reverseMentionStorage:'d1',loadHostTokens,linkReverseMentions:run};
 return store;
}
