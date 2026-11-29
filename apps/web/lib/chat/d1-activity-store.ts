import {currentQueryAbortSignal,visibleChannelWhere,type ChatEventType,type Platform} from '@tsukimi/db';
import {withD1YouTubeCommit,postgresLowerSql} from '@tsukimi/db/d1';
import type {NativeWebBinding} from '@/lib/db/native-web-context';
import {nativePublicIdentity as identity,nativeVisibleStreamWhere} from '@/lib/db/d1-public-read';
import type {ChatActivityChannel,ChatActivityLog,ChatActivitySession} from '@/lib/favorites/chat-activity-queries';
import {serializeChatActivityLog,type ChatActivityEntry,type ChatActivityLogView,type PublicChatActivityScope} from './activity-shared';

const utf8=new TextEncoder(),MAX_CHANNELS=1000;
const cutoff=(days:number)=>`strftime('%Y-%m-%dT%H:%M:%f','now','-${days} days')||'000Z'`;
const joins='JOIN public__stream s ON s.id=ce.stream_id JOIN public__channel host_c ON host_c.id=s.channel_id';
const projection=`ce.id AS event_id,ce.event_type,ce.message,ce.amount_micros,ce.currency,ce.ts_emitted,ce.ts_offset_seconds,s.id AS stream_id,s.title AS stream_title,s.platform AS stream_platform,s.platform_video_id AS stream_video_id,host_c.slug AS host_slug,host_c.display_name AS host_display_name,host_c.avatar_url AS host_avatar_url`;
const authorIndex='public__chat_event ce INDEXED BY public__chat_event_author_channel_idx';
interface EventRow {
 event_id:string|null;event_type:ChatEventType;message:string|null;amount_micros:number|string|null;currency:string|null;
 ts_emitted:string;ts_offset_seconds:number|string|null;stream_id:string;stream_title:string;stream_platform:Platform;
 stream_video_id:string;host_slug:string;host_display_name:string;host_avatar_url:string|null;
}
function date(value:string):Date {const result=new Date(value);if(!Number.isFinite(result.getTime()))throw Error('Invalid chat timestamp');return result;}
function number(value:number|string|null):number|null {if(value===null)return null;const n=Number(value);return Number.isFinite(n)?n:null;}
function count(value:unknown):number {const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid chat count');return n;}
function log(channelId:string,rows:EventRow[],limit:number):ChatActivityLog {
 const events=rows.filter(r=>r.event_id!==null),byStream=new Map<string,ChatActivitySession>();
 for(const row of events.slice(0,limit)){
  const ts=date(row.ts_emitted);let session=byStream.get(row.stream_id);
  if(!session){session={streamId:identity(row.stream_id),title:row.stream_title,platform:row.stream_platform,platformVideoId:row.stream_video_id,host:{slug:row.host_slug,displayName:row.host_display_name,avatarUrl:row.host_avatar_url},latestAt:ts,messages:[]};byStream.set(row.stream_id,session);}
  session.messages.push({id:identity(row.event_id!),eventType:row.event_type,message:row.message,amountMicros:number(row.amount_micros),currency:row.currency,tsEmitted:ts,tsOffsetSeconds:number(row.ts_offset_seconds)});
 }
 const sessions=[...byStream.values()];for(const session of sessions)session.messages.reverse();
 return {channelId,sessions,truncated:events.length>limit};
}
function match(scope:PublicChatActivityScope){
 if(scope==='own')return "ce.author_channel_uuid=s.channel_id AND s.topic_slug IS NOT 'freechat'";
 if(scope==='others')return 'ce.author_channel_uuid<>s.channel_id';
 throw Error('Invalid public chat scope');
}

/** Retains the public and private filters separately; no shared private cache. */
export function createD1ChatActivityStore(binding:NativeWebBinding){
 async function read<T>(sql:string,params:(string|number|null)[],max:number):Promise<T[]>{
  if(utf8.encode(JSON.stringify(params)).length>65536)throw Error('Chat activity input exceeds64KiB');
  return withD1YouTubeCommit(5000,async()=>{
   const rs=await binding.batch([binding.prepare(sql).bind(...params)]);
   if(!Array.isArray(rs)||rs.length!==1||utf8.encode(JSON.stringify(rs)).length>2*1024*1024)throw Error('Invalid chat activity receipt');
   const r=rs[0]!;if(r?.success!==true||!Array.isArray(r.results)||r.results.length>max||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||r.meta.rows_written!==0||!Number.isSafeInteger(r.meta.size_after)||r.meta.size_after<0)throw Error('Invalid chat activity read; do not retry');
   return r.results as T[];
  },currentQueryAbortSignal());
 }
 return {
  async publicList(scope:PublicChatActivityScope):Promise<ChatActivityEntry[]>{
   const rows=await read<{channel_id:string;slug:string;display_name:string;avatar_url:string|null;message_count:number;stream_count:number}>(`WITH authors AS MATERIALIZED(SELECT id,slug,display_name,avatar_url FROM public__channel author_c WHERE ${visibleChannelWhere('author_c')}),activity AS(SELECT ce.author_channel_uuid AS channel_id,count(*) AS message_count,count(DISTINCT ce.stream_id) AS stream_count,max(ce.ts_emitted) AS latest_at FROM authors a JOIN ${authorIndex} ON ce.author_channel_uuid=a.id ${joins} WHERE ${match(scope)} AND ${nativeVisibleStreamWhere('s','host_c')} AND ce.ts_emitted>${cutoff(30)} GROUP BY ce.author_channel_uuid) SELECT a.id AS channel_id,a.slug,a.display_name,a.avatar_url,coalesce(activity.message_count,0) AS message_count,coalesce(activity.stream_count,0) AS stream_count FROM authors a LEFT JOIN activity ON activity.channel_id=a.id ORDER BY activity.latest_at DESC NULLS LAST,${postgresLowerSql('a.display_name')},a.id LIMIT ${MAX_CHANNELS+1}`,[],MAX_CHANNELS);
   return rows.map(r=>({channelId:identity(r.channel_id),slug:r.slug,displayName:r.display_name,avatarUrl:r.avatar_url,messageCount:count(r.message_count),streamCount:count(r.stream_count)}));
  },
  async publicLog(slug:string,scope:PublicChatActivityScope):Promise<ChatActivityLogView|null>{
   if(typeof slug!=='string')throw Error('Invalid channel slug');
   const rows=await read<EventRow&{channel_id:string}>(`WITH author AS MATERIALIZED(SELECT id FROM public__channel author_c WHERE slug=? AND ${visibleChannelWhere('author_c')}),recent AS MATERIALIZED(SELECT ${projection} FROM ${authorIndex} ${joins} WHERE ce.author_channel_uuid=(SELECT id FROM author) AND ${match(scope)} AND ${nativeVisibleStreamWhere('s','host_c')} AND ce.ts_emitted>${cutoff(30)} ORDER BY ce.ts_emitted DESC LIMIT 51) SELECT author.id AS channel_id,recent.* FROM author LEFT JOIN recent ON true ORDER BY recent.ts_emitted DESC NULLS LAST`,[slug],51);
   return rows[0]?serializeChatActivityLog(log(identity(rows[0].channel_id),rows,50)):null;
  },
  async favoriteChannels(channelIds:string[]):Promise<ChatActivityChannel[]>{
   if(!Array.isArray(channelIds)||channelIds.length>MAX_CHANNELS)throw Error('Favorite chat channel list exceeds1000');
   if(channelIds.length===0)return [];
   const ids=[...new Set(channelIds.map(identity))];
   const rows=await read<{channel_id:string;message_count:number;stream_count:number;latest_at:string}>(`SELECT ce.author_channel_uuid AS channel_id,count(*) AS message_count,count(DISTINCT ce.stream_id) AS stream_count,max(ce.ts_emitted) AS latest_at FROM ${authorIndex} JOIN public__stream s ON s.id=ce.stream_id WHERE ce.author_channel_uuid IN(SELECT value FROM json_each(?)) AND ce.author_channel_uuid<>s.channel_id AND s.is_hidden=false AND ce.ts_emitted>${cutoff(90)} GROUP BY ce.author_channel_uuid ORDER BY max(ce.ts_emitted) DESC`,[JSON.stringify(ids)],ids.length);
   return rows.map(r=>({channelId:identity(r.channel_id),messageCount:count(r.message_count),streamCount:count(r.stream_count),latestAt:date(r.latest_at)}));
  },
  async favoriteLog(channelId:string):Promise<ChatActivityLog>{
   const author=identity(channelId),rows=await read<EventRow>(`SELECT ${projection} FROM ${authorIndex} ${joins} WHERE ce.author_channel_uuid=? AND ce.author_channel_uuid<>s.channel_id AND s.is_hidden=false AND ce.ts_emitted>${cutoff(90)} ORDER BY ce.ts_emitted DESC LIMIT 151`,[author],151);
   return log(author,rows,150);
  },
 };
}
