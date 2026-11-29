import {currentQueryAbortSignal,withQueryDeadline} from '@tsukimi/db';
import {verifyWebsubSubscription,enqueueWebsubEvent,findChannelByPlatformId,prepareWebsubSnapshot,applyWebsubSnapshot} from '@tsukimi/db/d1';
import type {NativeWebBinding} from '@/lib/db/native-web-context';
import type {WebsubStore} from './store';
const utf8=new TextEncoder();
const validId=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
/** One bounded RPC; unknown receipts are errors, never permission to replay. */
function checked(binding:NativeWebBinding,maxRead:number,maxWrite:number,maxInputBytes=16384,batchSize=1,receiptCheck?:(receipt:unknown)=>void):NativeWebBinding {
 const raw=new WeakMap<object,ReturnType<NativeWebBinding['prepare']>>();
 const validate=(value:unknown)=>{
  const rows=value as {success?:boolean;results?:unknown[];meta?:{rows_read?:number;rows_written?:number;size_after?:number}};
  if(!rows||rows.success!==true||!Array.isArray(rows.results)||rows.results.length>1||utf8.encode(JSON.stringify(rows)).byteLength>32768
   ||![rows.meta?.rows_read,rows.meta?.rows_written,rows.meta?.size_after].every(v=>Number.isSafeInteger(v)&&(v as number)>=0)
   ||rows.meta!.rows_read!>maxRead||rows.meta!.rows_written!>maxWrite)throw Error('Invalid native WebSub receipt; outcome may have committed');
  receiptCheck?.(rows);
 };
 const wrap=(statement:ReturnType<NativeWebBinding['prepare']>):ReturnType<NativeWebBinding['prepare']>=>{
  const value={
   bind(...args:unknown[]){if(utf8.encode(JSON.stringify(args)).byteLength>maxInputBytes)throw Error('WebSub input exceeds bound');return wrap(statement.bind(...args));},
   async all(){currentQueryAbortSignal()?.throwIfAborted();const value=await statement.all();validate(value);return value;},
  } as ReturnType<NativeWebBinding['prepare']>;
  raw.set(value,statement);return value;
 };
 return {
  prepare:sql=>wrap(binding.prepare(sql)),
  async batch(statements){
   currentQueryAbortSignal()?.throwIfAborted();
   if(statements.length!==batchSize)throw Error('Unexpected native WebSub batch');
   const values=await binding.batch(statements.map(statement=>{const value=raw.get(statement);if(!value)throw Error('Foreign WebSub statement');return value;}));
   if(!Array.isArray(values)||values.length!==batchSize)throw Error('Invalid native WebSub receipt');
   for(const value of values)validate(value);
   if(values.reduce((sum,value)=>sum+value.meta.rows_read,0)>maxRead||values.reduce((sum,value)=>sum+value.meta.rows_written,0)>maxWrite)throw Error('Native WebSub cumulative receipt exceeds bound; outcome may have committed');
   return values;
  },
 } as NativeWebBinding;
}
export function createD1WebsubStore(binding:NativeWebBinding):WebsubStore {
 return {
  findTalent:channelId=>withQueryDeadline(5000,async()=>{
   const row=await findChannelByPlatformId(checked(binding,32,0),'youtube',channelId);
   if(row!==null&&(!validId(row?.channelId)||!validId(row?.linkId)))throw Error('Invalid WebSub channel identifier receipt');
   return row;
  }),
  applySnapshot:(link,channelId,snapshot)=>withQueryDeadline(5000,async()=>{
   const command=await prepareWebsubSnapshot({link_id:link.linkId,channel_id:link.channelId,platform:'youtube',platform_channel_id:channelId},{channelId:link.channelId,platform:'youtube',channelMeta:snapshot.channel,streams:snapshot.streams});
   return applyWebsubSnapshot(checked(binding,250000,30000,2*1048576+16384,4),command);
  }),
  enqueue:input=>withQueryDeadline(5000,async()=>Boolean(await enqueueWebsubEvent(checked(binding,32,16,16384,1,value=>{
   const receipt=value as {results:{id?:unknown}[];meta:{changes?:number;rows_written:number}};
   const inserted=receipt.results.length===1;
   if(!Number.isSafeInteger(receipt.meta.changes)
    ||(inserted?receipt.meta.changes!==1||receipt.meta.rows_written<1||!validId(receipt.results[0]?.id):receipt.meta.changes!==0||receipt.meta.rows_written!==0))throw Error('Invalid WebSub enqueue receipt acknowledgement; outcome may have committed');
  }),{platform:'youtube',...input}))),
  lookupVerification:(kind,channelId)=>withQueryDeadline(5000,async()=>{
   const table=kind==='youtube'?'public__channel_platform_link':'public__clip_channel';
   const value=await checked(binding,32,0).prepare(`SELECT id,websub_subscribe_attempted_at AS attempted FROM ${table} WHERE platform='youtube' AND platform_channel_id=? ${kind==='clips'?"AND review_status='approved'":''} LIMIT 1`).bind(channelId).all<{id:string;attempted:string|null}>();
   const row=value.results[0];
   if(row&&(!validId(row.id)||(row.attempted!==null&&(typeof row.attempted!=='string'||!Number.isFinite(new Date(row.attempted).valueOf())))))throw Error('Invalid WebSub verification receipt');
   return row?{id:row.id,subscribeAttemptedAt:row.attempted===null?null:new Date(row.attempted)}:null;
  }),
  recordVerification:input=>withQueryDeadline(5000,async()=>{await verifyWebsubSubscription(checked(binding,64,32),input);}),
 };
}
