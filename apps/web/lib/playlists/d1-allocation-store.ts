import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal,type UserPlaylistType} from '@tsukimi/db';
import type {ActionResult} from '@/lib/actions/kernel';
import type {PlaylistAllocationStore,OwnedPlaylist,ResolvedPlaylistImport} from './allocation-store';
import {actionError} from '@/lib/action-error';
const utf8=new TextEncoder(),decoder=new TextDecoder();
const unavailable={ok:false as const,error:actionError('actionError.playlistSaveFailed')};
const missing={ok:false as const,error:actionError('actionError.playlistNotFound')};
const fullLists={ok:false as const,error:actionError('actionError.playlistLimit',{max:50})};
function identity(value:string) {
  if(typeof value!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))throw Error('Invalid playlist identity');
  return value.toLowerCase();
}
function text(value:string) {
  if(typeof value!=='string'||value.includes('\0'))throw Error('Invalid playlist text');
  return decoder.decode(utf8.encode(value));
}
function kind(value:UserPlaylistType):'music'|'stream' {
  if(value!=='music'&&value!=='stream')throw Error('Unsupported playlist type');return value;
}
function limit(type:'music'|'stream') {return type==='music'?200:50;}
function bound(value:unknown) {if(utf8.encode(JSON.stringify(value)).byteLength>65536)throw Error('Playlist command exceeds64KiB');}
function owned(row:Record<string,unknown>|undefined):OwnedPlaylist|null {
  if(!row)return null;
  if(typeof row.id!=='string'||identity(row.id)!==row.id||typeof row.name!=='string'||
    (row.share_token!==null&&typeof row.share_token!=='string')||!['off','all','one'].includes(String(row.repeat_mode))||
    ![0,1].includes(row.shuffle_enabled as number))throw Error('Invalid playlist row');
  return {id:row.id,name:row.name,shareToken:row.share_token as string|null,
    repeatMode:row.repeat_mode as OwnedPlaylist['repeatMode'],shuffleEnabled:row.shuffle_enabled===1};
}
const projection='id,name,share_token,repeat_mode,shuffle_enabled';

/** Named atomic operations. No interactive transaction or advisory-lock shim. */
export function createD1PlaylistAllocationStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):PlaylistAllocationStore {
  createD1Db(binding as AnyD1Database);
  const statement=(sql:string,values:(string|number|null)[]=[])=>binding.prepare(sql).bind(...values);
  async function batch(statements:Parameters<typeof binding.batch>[0],caps:number[]) {
    return withD1YouTubeCommit(5000,async()=>{
      const result=await binding.batch(statements);
      if(!Array.isArray(result)||result.length!==caps.length||utf8.encode(JSON.stringify(result)).byteLength>131072||
        result.some((r,i)=>r?.success!==true||!Array.isArray(r.results)||r.results.length>caps[i]!||
          !Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0))throw Error('Invalid or over-bound playlist receipt');
      return result.map(r=>r.results as Record<string,unknown>[]);
    },currentQueryAbortSignal());
  }
  async function write<T>(fn:()=>Promise<ActionResult<T>>):Promise<ActionResult<T>> {
    try{return await fn();}catch{return unavailable;}
  }
  async function findFirst(userId:string,type:UserPlaylistType) {
    const rows=await batch([statement(`SELECT ${projection} FROM public__user_playlist WHERE user_id=? AND playlist_type=?
      ORDER BY display_order,created_at LIMIT 1`,[identity(userId),kind(type)])],[1]);return owned(rows[0]![0]);
  }
  const store:PlaylistAllocationStore={
    async createBoundedPlaylist(userId,type,name) {
      return write(async()=>{
        userId=identity(userId);type=kind(type);name=text(name);bound(name);
        const rows=await batch([
          statement(`INSERT INTO public__user_playlist(user_id,playlist_type,name,display_order)
            SELECT ?,?,?,COALESCE(MAX(display_order),-1)+1 FROM public__user_playlist
            WHERE user_id=? AND playlist_type=? HAVING COUNT(*)<50 ON CONFLICT DO NOTHING`,[userId,type,name,userId,type]),
          statement('SELECT id FROM public__user_playlist WHERE user_id=? AND playlist_type=? AND name=? LIMIT 1',[userId,type,name]),
        ],[0,1]);
        const id=rows[1]![0]?.id;if(typeof id==='string')return {ok:true,data:identity(id)};
        return fullLists;
      });
    },
    async addBoundedPlaylistItem(userId,playlistId,type,itemId) {
      return write(async()=>{
        userId=identity(userId);playlistId=identity(playlistId);const t=kind(type);itemId=identity(itemId);
        const cap=limit(t),column=t==='music'?'performance_id':'stream_id';
        const rows=await batch([
          statement(`SELECT p.id,(SELECT COUNT(*) FROM public__user_playlist_item WHERE playlist_id=p.id) AS n,
            EXISTS(SELECT 1 FROM public__user_playlist_item WHERE playlist_id=p.id AND ${column}=?) AS already
            FROM public__user_playlist p WHERE p.id=? AND p.user_id=? AND p.playlist_type=? LIMIT 1`,[itemId,playlistId,userId,t]),
          statement(`INSERT INTO public__user_playlist_item(playlist_id,${column},display_order)
            SELECT ?,?,COALESCE(MAX(display_order),-1)+1 FROM public__user_playlist_item WHERE playlist_id=?
            HAVING COUNT(*)<${cap} AND EXISTS(SELECT 1 FROM public__user_playlist WHERE id=? AND user_id=? AND playlist_type=?)
            ON CONFLICT DO NOTHING`,[playlistId,itemId,playlistId,playlistId,userId,t]),
        ],[1,0]);
        const row=rows[0]![0];if(!row)return missing;
        if(row.already===1)return {ok:true,data:null};
        if(!Number.isSafeInteger(row.n)||Number(row.n)<0||row.already!==0)throw Error('Invalid playlist count');
        return Number(row.n)>=cap?{ok:false,error:actionError('actionError.playlistFull', { max: cap })}:{ok:true,data:null};
      });
    },
    async ensureDefaultPlaylist(userId,type,name) {
      // Preserve the common existing-default fast path: one read, no write.
      const existing=await findFirst(userId,type);if(existing)return existing;
      const result=await write(async()=>{
        userId=identity(userId);type=kind(type);name=text(name);bound(name);
        const rows=await batch([
          statement(`INSERT INTO public__user_playlist(user_id,playlist_type,name,display_order)
            SELECT ?,?,?,0 WHERE NOT EXISTS(SELECT 1 FROM public__user_playlist WHERE user_id=? AND playlist_type=?)
            ON CONFLICT DO NOTHING`,[userId,type,name,userId,type]),
          statement(`SELECT ${projection} FROM public__user_playlist WHERE user_id=? AND playlist_type=?
            ORDER BY display_order,created_at LIMIT 1`,[userId,type]),
        ],[0,1]);
        return {ok:true,data:owned(rows[1]![0])};
      });return result.ok?result.data:null;
    },
    findFirstPlaylist:findFirst,
    async findPlaylistIdByName(userId,type,name) {
      name=text(name);bound(name);const rows=await batch([statement('SELECT id FROM public__user_playlist WHERE user_id=? AND playlist_type=? AND name=? LIMIT 1',[identity(userId),kind(type),name])],[1]);
      const id=rows[0]![0]?.id;return id===undefined?null:identity(id as string);
    },
    async getOwnedPlaylist(userId,playlistId,type) {
      const rows=await batch([statement(`SELECT ${projection} FROM public__user_playlist WHERE id=? AND user_id=? AND playlist_type=? LIMIT 1`,[identity(playlistId),identity(userId),kind(type)])],[1]);return owned(rows[0]![0]);
    },
    async nextItemOrder(playlistId) {
      const rows=await batch([statement('SELECT COALESCE(MAX(display_order),-1)+1 AS next FROM public__user_playlist_item WHERE playlist_id=?',[identity(playlistId)])],[1]);
      const next=rows[0]![0]?.next;if(!Number.isSafeInteger(next))throw Error('Invalid playlist order');return next as number;
    },
    async updateItemOrder(playlistId,targetColumn,orderedIds) {
      playlistId=identity(playlistId);if(!['stream_id','performance_id'].includes(targetColumn)||!Array.isArray(orderedIds)||orderedIds.length>(targetColumn==='stream_id'?50:200))throw Error('Invalid playlist order');
      const encoded=JSON.stringify(orderedIds.map(identity));bound(encoded);if(!orderedIds.length)return;
      await batch([statement(`WITH positions AS MATERIALIZED (SELECT value AS target,MIN(CAST(key AS INTEGER)) AS position FROM json_each(?) GROUP BY value)
        UPDATE public__user_playlist_item SET display_order=positions.position FROM positions
        WHERE playlist_id=? AND ${targetColumn}=positions.target`,[encoded,playlistId])],[0]);
    },
    async importResolvedPlaylist(userId,input:ResolvedPlaylistImport) {
      return write(async()=>{
        userId=identity(userId);const type=kind(input.playlistType),cap=limit(type),column=type==='music'?'performance_id':'stream_id';
        if(!Array.isArray(input.itemIds)||input.itemIds.some(id=>typeof id!=='string')||!['new','append'].includes(input.target?.mode))throw Error('Invalid playlist import');
        bound(input);
        // Match JS dedup/truncation before the source UUID column normalizes ids.
        const ids=Array.from(new Set(input.itemIds)).slice(0,cap);ids.forEach(identity);
        const encoded=JSON.stringify(ids);
        if(input.target.mode==='append') {
          if(!input.target.playlistId)return missing;const playlistId=identity(input.target.playlistId);
          const cte=`WITH owner AS MATERIALIZED (
            SELECT id,name,(SELECT COUNT(*) FROM public__user_playlist_item WHERE playlist_id=p.id) AS n,
              (SELECT COALESCE(MAX(display_order),-1)+1 FROM public__user_playlist_item WHERE playlist_id=p.id) AS next
            FROM public__user_playlist p WHERE id=? AND user_id=? AND playlist_type=?
          ), selected AS MATERIALIZED (
            SELECT value AS target,CAST(key AS INTEGER) AS position FROM json_each(?)
            WHERE value NOT IN (SELECT ${column} FROM public__user_playlist_item WHERE playlist_id=? AND ${column} IS NOT NULL)
            ORDER BY CAST(key AS INTEGER) LIMIT MAX(0,${cap}-COALESCE((SELECT n FROM owner),${cap}))
          )`;
          const params=[playlistId,userId,type,encoded,playlistId];
          const rows=await batch([
            statement(`${cte} SELECT id,name,(SELECT COUNT(*) FROM selected) AS imported FROM owner`,params),
            statement(`${cte} INSERT INTO public__user_playlist_item(playlist_id,${column},display_order)
              SELECT owner.id,lower(selected.target),owner.next+ROW_NUMBER() OVER(ORDER BY selected.position)-1 FROM selected CROSS JOIN owner
              WHERE 1 ON CONFLICT DO NOTHING`,params),
          ],[1,0]);
          const row=rows[0]![0];if(!row)return missing;
          if(typeof row.name!=='string'||!Number.isSafeInteger(row.imported)||Number(row.imported)<0||Number(row.imported)>ids.length)throw Error('Invalid import receipt');
          return {ok:true,data:{playlistId,name:row.name,imported:Number(row.imported),skipped:input.itemIds.length-Number(row.imported)}};
        }
        const base=(input.name.trim().replace(/\s+/g,' ')||'Imported playlist').slice(0,48);
        const candidates=[base,...Array.from({length:98},(_,i)=>{const suffix=` (${i+2})`;return base.slice(0,48-suffix.length)+suffix;})];
        // Source name selection compares JS strings before the UTF-8 wire replaces
        // a split surrogate. Such a candidate cannot match a stored valid string;
        // a resulting UNIQUE error must still roll the import back.
        const names=JSON.stringify(candidates.map(name=>({name:text(name),comparable:name===text(name)?1:0}))),description=input.description===null?null:text(input.description);
        if(!['off','all','one'].includes(input.repeatMode)||typeof input.shuffleEnabled!=='boolean'||!['manual','tsubaki_share','json','youtube'].includes(input.importSource))throw Error('Invalid playlist settings');
        const playlistId=crypto.randomUUID();
        const rows=await batch([
          statement(`WITH names AS (SELECT json_extract(value,'$.name') AS name,json_extract(value,'$.comparable') AS comparable,CAST(key AS INTEGER) AS position FROM json_each(?))
            INSERT INTO public__user_playlist(id,user_id,playlist_type,name,description,repeat_mode,shuffle_enabled,import_source,display_order)
            SELECT ?,?,?,names.name,?,?,?,?,COALESCE((SELECT MAX(display_order) FROM public__user_playlist WHERE user_id=? AND playlist_type=?),-1)+1
            FROM names WHERE (names.comparable=0 OR NOT EXISTS(SELECT 1 FROM public__user_playlist WHERE user_id=? AND playlist_type=? AND name=names.name))
              AND (SELECT COUNT(*) FROM public__user_playlist WHERE user_id=? AND playlist_type=?)<50
            ORDER BY names.position LIMIT 1 RETURNING id,name`,[names,playlistId,userId,type,description,input.repeatMode,Number(input.shuffleEnabled),input.importSource,userId,type,userId,type,userId,type]),
          statement(`INSERT INTO public__user_playlist_item(playlist_id,${column},display_order)
            SELECT ?,lower(value),CAST(key AS INTEGER) FROM json_each(?)
            WHERE EXISTS(SELECT 1 FROM public__user_playlist WHERE id=? AND user_id=? AND playlist_type=?)
            ON CONFLICT DO NOTHING`,[playlistId,encoded,playlistId,userId,type]),
        ],[1,0]);
        const row=rows[0]![0];if(!row)return fullLists;
        if(row.id!==playlistId||typeof row.name!=='string')throw Error('Invalid import receipt');
        const selectedName=candidates.find(name=>text(name)===row.name);
        if(selectedName===undefined)throw Error('Invalid import name receipt');
        return {ok:true,data:{playlistId,name:selectedName,imported:ids.length,skipped:input.itemIds.length-ids.length}};
      });
    },
  };return store;
}
