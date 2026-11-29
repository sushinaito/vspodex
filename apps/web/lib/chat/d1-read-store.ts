import {currentQueryAbortSignal,type ChatEventType} from '@tsukimi/db';
import {withD1YouTubeCommit} from '@tsukimi/db/d1';
import type {NativeWebBinding} from '@/lib/db/native-web-context';
import {nativePublicIdentity as identity,nativeVisibleStreamWhere} from '@/lib/db/d1-public-read';
import {TIMELINE_LIMIT,type ChatHighlights} from './highlights-shared';
const paid="('superchat','super_sticker','pinned')",encoder=new TextEncoder();
const micros=(column:string)=>`(unixepoch(substr(${column},1,19)||'Z')*1000000+CAST(substr(${column},21,6)AS INTEGER))`;
type State=Omit<ChatHighlights['state'],'scTotalsByCurrency'>;
interface Appearance {channel_id:string;channel_slug:string;channel_display_name:string;channel_avatar_url:string|null;first_seen_at:string;event_count:number}
interface Event {
 id:string;eventType:ChatEventType;authorDisplayName:string;authorPhotoUrl:string|null;
 authorChannelSlug:string|null;authorChannelDisplayName:string|null;authorChannelAvatarUrl:string|null;
 isOwner:boolean;isModerator:boolean;message:string|null;messageRuns:unknown;stickerUrl:string|null;
 amountMicros:number|null;currency:string|null;bodyBackgroundColor:string|null;tsEmitted:Date;tsOffsetSeconds:number|null;
}
export interface NativeViewerRow {sampled_at:Date;viewers:number;segment:number;fragmented:boolean}
const timestamp=(value:string)=>{const date=new Date(value);if(!Number.isFinite(date.getTime()))throw Error('Invalid chat timestamp');return date};
// Drizzle postgres.js keeps timestamptz text for raw execute() projections.
// Preserve that UTC wire value (including microseconds) for roster appearances.
function rawTimestamp(value:string){
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value))throw Error('Invalid canonical chat timestamp');
 timestamp(value);
 const fraction=value.slice(20,26).replace(/0+$/,'');
 return value.slice(0,19).replace('T',' ')+(fraction?'.'+fraction:'')+'+00';
}
function iso(value:string){const date=timestamp(value);return date.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');}
/** Original sequential read boundaries, with native scalar/date/JSON decoding. */
export function createD1ChatReadStore(binding:NativeWebBinding){
 async function read<T>(sql:string,params:(string|number|null)[],limit:number):Promise<T[]>{
  if(encoder.encode(JSON.stringify(params)).length>65536)throw Error('Chat read input exceeds64KiB');
  return withD1YouTubeCommit(5000,async()=>{
   const rs=await binding.batch([binding.prepare(sql).bind(...params)]),r=rs?.[0];
   if(!Array.isArray(rs)||rs.length!==1||r?.success!==true||!Array.isArray(r.results)||r.results.length>limit||encoder.encode(JSON.stringify(rs)).length>2*1024*1024||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||r.meta.rows_written!==0||!Number.isSafeInteger(r.meta.size_after)||r.meta.size_after<0)throw Error('Invalid chat read receipt; do not retry');
   return r.results as T[];
  },currentQueryAbortSignal());
 }
 return {
  async lookup(platform:'youtube',videoId:string){
   const rows=await read<{id:string;status:string;actualStartAt:string|null;actualEndAt:string|null}>(`SELECT s.id,s.status,s.actual_start_at AS actualStartAt,s.actual_end_at AS actualEndAt FROM public__stream s JOIN public__channel c ON c.id=s.channel_id WHERE s.platform=? AND s.platform_video_id=? AND ${nativeVisibleStreamWhere('s','c')} LIMIT 1`,[platform,videoId],1);
   return rows.map(r=>({...r,actualStartAt:r.actualStartAt===null?null:timestamp(r.actualStartAt),actualEndAt:r.actualEndAt===null?null:timestamp(r.actualEndAt)}));
  },
  state(streamId:string):Promise<State[]>{return read(`SELECT status,mode,total_messages_seen AS totalMessagesSeen,unique_chatters_seen AS uniqueChattersSeen,peak_messages_per_minute AS peakMessagesPerMinute,events_persisted AS eventsPersisted,(SELECT count(*) FROM public__chat_event WHERE stream_id=?1 AND event_type IN ${paid}) AS paidEventCount FROM public__chat_ingest_state WHERE stream_id=?1 LIMIT 1`,[identity(streamId)],1)},
  totals(streamId:string):Promise<{currency:string;total_micros:string}[]>{return read("SELECT currency,CAST(sum(amount_micros)AS TEXT)AS total_micros FROM public__chat_event WHERE stream_id=? AND event_type IN('superchat','super_sticker') AND amount_micros IS NOT NULL AND currency IS NOT NULL GROUP BY currency LIMIT 1001",[identity(streamId)],1000)},
  async appearances(streamId:string):Promise<Appearance[]>{
   const rows=await read<Omit<Appearance,'first_seen_at'>&{first_seen_at:string}>(`SELECT c.id AS channel_id,c.slug AS channel_slug,c.display_name AS channel_display_name,c.avatar_url AS channel_avatar_url,min(ce.ts_emitted)AS first_seen_at,count(*)AS event_count FROM public__chat_event ce JOIN public__channel c ON c.id=ce.author_channel_uuid WHERE ce.stream_id=?1 AND ce.author_channel_uuid IS NOT NULL AND ce.author_channel_uuid<>(SELECT channel_id FROM public__stream WHERE id=?1) GROUP BY c.id,c.slug,c.display_name,c.avatar_url ORDER BY first_seen_at ASC LIMIT 1001`,[identity(streamId)],1000);
   return rows.map(r=>({...r,first_seen_at:rawTimestamp(r.first_seen_at)}));
  },
  async events(streamId:string):Promise<Event[]>{
   const rows=await read<Omit<Event,'tsEmitted'|'isOwner'|'isModerator'>&{tsEmitted:string;isOwner:number;isModerator:number}>(`SELECT ce.id,ce.event_type AS eventType,ce.author_display_name AS authorDisplayName,ce.author_photo_url AS authorPhotoUrl,c.slug AS authorChannelSlug,c.display_name AS authorChannelDisplayName,c.avatar_url AS authorChannelAvatarUrl,ce.is_owner AS isOwner,ce.is_moderator AS isModerator,ce.message,CASE WHEN coalesce(ce.message,'') GLOB '*:[^:]*:*' THEN json_extract(ce.raw_json,'$.message') ELSE NULL END AS messageRuns,CASE WHEN ce.event_type='super_sticker' THEN json_extract(ce.raw_json,'$.stickerUrl') ELSE NULL END AS stickerUrl,ce.amount_micros AS amountMicros,ce.currency,ce.body_background_color AS bodyBackgroundColor,ce.ts_emitted AS tsEmitted,ce.ts_offset_seconds AS tsOffsetSeconds FROM public__chat_event ce LEFT JOIN public__channel c ON c.id=ce.author_channel_uuid WHERE ce.stream_id=? ORDER BY ce.ts_emitted DESC LIMIT ${TIMELINE_LIMIT}`,[identity(streamId)],TIMELINE_LIMIT);
   return rows.map(r=>({...r,tsEmitted:timestamp(r.tsEmitted),isOwner:r.isOwner===1,isModerator:r.isModerator===1}));
  },
  buckets(streamId:string,start:string,bucketSeconds:number,bucketCount:number):Promise<{bucket_idx:number;sc_count:number}[]>{
   if(!Number.isSafeInteger(bucketSeconds)||bucketSeconds<1||!Number.isSafeInteger(bucketCount)||bucketCount<1)throw Error('Invalid monitor bucket bounds');
   return read(`SELECT min(?4-1,max(0,CAST(coalesce(ts_offset_seconds*1000000,${micros('ts_emitted')}-${micros('?2')})/(?3*1000000)AS INTEGER))) AS bucket_idx,count(*)AS sc_count FROM public__chat_event WHERE stream_id=?1 AND event_type IN ${paid} GROUP BY bucket_idx`,[identity(streamId),iso(start),bucketSeconds,bucketCount],bucketCount);
  },
  async viewers(streamId:string,start:string,quotaSavings:boolean):Promise<NativeViewerRow[]>{
   const cap=720,display=quotaSavings?cap:cap*2-1;
   const rolls=['first','min','max','last'].map(k=>`SELECT ${k}_at AS sampled_at,${k}_viewers AS viewers FROM public__stream_viewer_rollup WHERE stream_id=?1 AND last_at>=?2 AND ${k}_at>=?2`).join(' UNION ');
   const rows=await read<{sampled_at:string|null;viewers:number|null;segment:number|null;fragmented:number}>(`WITH observed AS(SELECT sampled_at,viewers FROM public__stream_viewer_snapshot WHERE stream_id=?1 AND sampled_at>=?2 UNION ${rolls}),gaps AS(SELECT *,CASE WHEN ${micros('sampled_at')}-lag(${micros('sampled_at')})OVER(ORDER BY sampled_at)>600000000 THEN 1 ELSE 0 END AS outage FROM observed),boundaries AS(SELECT *,outage=1 OR coalesce(lead(outage)OVER(ORDER BY sampled_at),0)=1 AS boundary FROM gaps),ranked AS(SELECT *,sum(outage)OVER(ORDER BY sampled_at)AS segment,row_number()OVER(ORDER BY sampled_at)AS rn,count(*)OVER()AS total,row_number()OVER(ORDER BY viewers DESC,sampled_at)AS peak_rank FROM boundaries),protected AS(SELECT *,boundary OR rn=1 OR rn=total OR peak_rank=1 AS mandatory FROM ranked),counted AS(SELECT *,count(*)FILTER(WHERE mandatory)OVER()AS required FROM protected),candidates AS(SELECT * FROM counted WHERE mandatory OR ${quotaSavings?`total<=${cap} OR rn=1 OR peak_rank=1 OR ((rn-1)*${cap-1}/max(1,total-1))>((rn-2)*${cap-1}/max(1,total-1))`:`rn%max(1,total/${cap})=0`}),limited AS(SELECT * FROM candidates ORDER BY mandatory DESC,rn LIMIT ${display}),result AS(SELECT sampled_at,viewers,segment,0 AS fragmented FROM limited WHERE required<=${display} UNION ALL SELECT NULL,NULL,NULL,1 WHERE EXISTS(SELECT 1 FROM counted WHERE required>${display}))SELECT * FROM result ORDER BY sampled_at`,[identity(streamId),iso(start)],display);
   return rows.map(r=>({sampled_at:r.sampled_at===null?new Date(0):timestamp(r.sampled_at),viewers:r.viewers??0,segment:r.segment??0,fragmented:r.fragmented===1}));
  },
 };
}
