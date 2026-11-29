import type {NativeWebBinding} from '@/lib/db/native-web-context';
import {currentQueryAbortSignal} from '@tsukimi/db';
import {actionError} from '@/lib/action-error';
import {withD1YouTubeCommit} from '@tsukimi/db/d1';
import {nativePublicIdentity as identity} from '@/lib/db/d1-public-read';
import {readPage} from '@/lib/pagination';
import type {ClipFeedFilters,IndexedClipFeedPage,UserClipState} from './postgres-read-store';
import {nativeClipCardColumns as card,nativeClipCardJoins as joins,nativeClipFilters as filtersSql,nativeClipCard as toCard,type NativeClipCardRow} from './d1-read-store';
const utf8=new TextEncoder(),MAX_FAVORITES=2000;
type Params=(string|number|null)[];
type Row=Record<string,unknown>;
const tables={favorite:['public__user_clip_favorite','clip_video_id'],block:['public__user_clip_block','clip_video_id'],channel:['public__user_clip_channel_block','clip_channel_id']} as const;
type Kind=keyof typeof tables;
const visible="v.status='visible' AND c.review_status='approved'";
function privateWhere(user:string,p:Params){const n=p.push(user);return `${visible} AND f.user_id=?${n} AND NOT EXISTS(SELECT 1 FROM public__user_clip_block b WHERE b.user_id=?${n} AND b.clip_video_id=v.id) AND NOT EXISTS(SELECT 1 FROM public__user_clip_channel_block b WHERE b.user_id=?${n} AND b.clip_channel_id=v.clip_channel_id)`;}

/** Private reads are uncached. Native selection never accepts a visitor binding. */
export function createD1PrivateClipStore(binding:NativeWebBinding){
 async function batch(statements:Array<[string,Params]>,limits:number[],maxBytes=65536,readOnly=false){
  if(utf8.encode(JSON.stringify(statements.map(s=>s[1]))).length>65536)throw Error('Private clip input exceeds64KiB');
  return withD1YouTubeCommit(5000,async()=>{
   const rs=await binding.batch(statements.map(([s,p])=>binding.prepare(s).bind(...p)));
   if(!Array.isArray(rs)||rs.length!==statements.length||utf8.encode(JSON.stringify(rs)).length>maxBytes||rs.some((r,i)=>r?.success!==true||!Array.isArray(r.results)||r.results.length>limits[i]!||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0||!Number.isSafeInteger(r.meta?.size_after)||r.meta.size_after<0||readOnly&&r.meta.rows_written!==0))throw Error('Invalid private clip receipt; do not retry');
   return rs;
  },currentQueryAbortSignal());
 }
 const read=async(sql:string,p:Params,max=1,bytes=65536)=>(await batch([[sql,p]],[max],bytes,true))[0]!.results as Row[];
 async function find(kind:Kind,user:string,target:string){const [table,column]=tables[kind],rows=await read(`SELECT id FROM ${table} WHERE user_id=? AND ${column}=? LIMIT 1`,[user,target]);return rows[0]?identity(String(rows[0].id)):null;}
 async function remove(kind:Kind,user:string,key:string){await batch([[`DELETE FROM ${tables[kind][0]} WHERE user_id=? AND id=?`,[user,key]]],[0]);}
 async function exists(target:string){if(!(await read('SELECT id FROM public__clip_video WHERE id=? LIMIT 1',[target])).length)throw Error('Clip not found.');}
 async function insert(kind:Kind,user:string,target:string,order?:number){
  const [table,column]=tables[kind],favorite=kind==='favorite';
  const first:Params=favorite?[user,target,order!,user]:[user,target];
  const rs=await batch([
   [`INSERT INTO ${table}(user_id,${column}${favorite?',display_order':''}) SELECT ?,?${favorite?',?':''}${favorite?` WHERE (SELECT count(*) FROM(SELECT 1 FROM ${table} WHERE user_id=? LIMIT ${MAX_FAVORITES}))<${MAX_FAVORITES}`:''} ON CONFLICT DO NOTHING`,first],
   [`SELECT id FROM ${table} WHERE user_id=? AND ${column}=? LIMIT 1`,[user,target]],
  ],[0,1]);
  if(rs[1]!.meta.rows_written!==0)throw Error('Invalid private clip read acknowledgement');
  const row=rs[1]!.results[0] as Row|undefined;
  if(!row){if(rs[0]!.meta.rows_written!==0)throw Error('Unknown private clip insert outcome');throw Error(actionError('actionError.clipFavoriteLimit',{max:MAX_FAVORITES}));}
  identity(String(row.id));
 }
 return {
  async toggleFavorite(userId:string,clipId:string){
   const user=identity(userId),target=identity(clipId),found=await find('favorite',user,target);
   if(found){await remove('favorite',user,found);return false;}
   await exists(target);const row=(await read('SELECT max(display_order) AS maximum,count(*) AS n FROM public__user_clip_favorite WHERE user_id=?',[user]))[0];
   if(!row||!Number.isSafeInteger(row.n)||Number(row.n)<0||row.maximum!==null&&!Number.isSafeInteger(row.maximum))throw Error('Invalid favorite statistics');
   if(Number(row.n)>=MAX_FAVORITES)throw Error(actionError('actionError.clipFavoriteLimit',{max:MAX_FAVORITES}));
   const order=Number(row.maximum??-1)+1;if(order< -2147483648||order>2147483647)throw Error('Invalid favorite order');
   await insert('favorite',user,target,order);return true;
  },
  async toggleBlock(userId:string,clipId:string){const user=identity(userId),target=identity(clipId),found=await find('block',user,target);if(found){await remove('block',user,found);return false;}await exists(target);await insert('block',user,target);return true;},
  async toggleChannelBlock(userId:string,channelId:string){const user=identity(userId),target=identity(channelId),found=await find('channel',user,target);if(found){await remove('channel',user,found);return false;}await insert('channel',user,target);return true;},
  async removeFavorite(userId:string,clipId:string){await batch([['DELETE FROM public__user_clip_favorite WHERE user_id=? AND clip_video_id=?',[identity(userId),identity(clipId)]]],[0]);},
  async moveFavorite(userId:string,clipId:string,direction:'up'|'down'){
   const user=identity(userId),target=identity(clipId);if(!['up','down'].includes(direction))throw Error('Invalid favorite direction');
   const p:Params=[],where=privateWhere(user,p),key=p.push(target),step=direction==='up'?-1:1,owner=p.push(user);
   const rs=await batch([
    ['SELECT count(*) AS n FROM(SELECT 1 FROM public__user_clip_favorite WHERE user_id=? LIMIT 2001)',[user]],
    [`WITH ordered AS MATERIALIZED(SELECT f.id,f.clip_video_id,row_number()OVER(ORDER BY f.display_order,f.id)-1 AS pos FROM public__user_clip_favorite f JOIN public__clip_video v ON v.id=f.clip_video_id JOIN public__clip_channel c ON c.id=v.clip_channel_id WHERE ${where}), source AS(SELECT pos FROM ordered WHERE clip_video_id=?${key}), positions AS(SELECT o.id,CASE WHEN o.pos=s.pos THEN s.pos+${step} WHEN o.pos=s.pos+${step} THEN s.pos ELSE o.pos END AS next_order FROM ordered o CROSS JOIN source s WHERE EXISTS(SELECT 1 FROM ordered WHERE pos=s.pos+${step})) UPDATE public__user_clip_favorite AS f SET display_order=p.next_order FROM positions p WHERE f.id=p.id AND f.user_id=?${owner} AND f.display_order IS NOT p.next_order AND(SELECT count(*) FROM(SELECT 1 FROM public__user_clip_favorite WHERE user_id=?${owner} LIMIT 2001))<=2000`,p],
   ],[1,0]);
   const count=(rs[0]!.results[0] as Row|undefined)?.n;if(!Number.isSafeInteger(count)||rs[0]!.meta.rows_written!==0)throw Error('Unknown private favorite ordering outcome');if(Number(count)>2000)throw Error('Favorite ordering exceeds2000rows');
  },
  async state(userId:string):Promise<UserClipState>{
   const user=identity(userId),rs=await batch(Object.values(tables).map(([table,column])=>[`SELECT ${column} AS target FROM ${table} WHERE user_id=? LIMIT 100001`,[user]]),[100000,100000,100000],16*1024*1024,true);
   const ids=rs.map(r=>r.results.map(v=>identity(String((v as Row).target))));return {favoriteIds:ids[0]!,blockedClipIds:ids[1]!,blockedChannelIds:ids[2]!};
  },
  async listFavorites(userId:string,filters:ClipFeedFilters={},page=1):Promise<IndexedClipFeedPage>{
   const user=identity(userId),p:Params=[],where=[privateWhere(user,p),filtersSql(filters,p)].join(' AND '),bounded=readPage(String(page)),offset=p.push((bounded-1)*24);
   const rows=await read(`SELECT ${card},count(*)OVER() AS total FROM public__user_clip_favorite f JOIN public__clip_video v ON v.id=f.clip_video_id ${joins} WHERE ${where} ORDER BY f.display_order,f.id LIMIT 24 OFFSET ?${offset}`,p,24,2*1024*1024) as unknown as NativeClipCardRow[];
   const total=rows[0]?.total??(bounded>1?Number((await read(`SELECT count(*) AS total FROM public__user_clip_favorite f JOIN public__clip_video v ON v.id=f.clip_video_id JOIN public__clip_channel c ON c.id=v.clip_channel_id WHERE ${where}`,p.slice(0,-1)))[0]?.total??0):0);
   if(!Number.isSafeInteger(total)||total<0)throw Error('Invalid private favorite total');
   return {clips:rows.map(r=>toCard(r,[])),total,hasNext:bounded*24<total};
  },
 };
}
