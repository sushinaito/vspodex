import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,userFavorite,channel,eq,and,asc,sql,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import {actionError} from '@/lib/action-error';
import {MAX_FAVORITES_PER_USER,type FavoriteStore} from './store';
const utf8=new TextEncoder();
function identity(value:string) {
  if(typeof value!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))throw Error('Invalid favorite identity');
  return value.toLowerCase();
}

/** Explicit binding, one bounded statement per operation, no retry or fallback. */
export function createD1FavoriteStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):FavoriteStore {
  createD1Db(binding as AnyD1Database);
  async function batch(statements:Parameters<typeof binding.batch>[0],maxRows:number) {
    const result=await binding.batch(statements);
    if(!Array.isArray(result)||result.length!==1||utf8.encode(JSON.stringify(result)).byteLength>524288||
      result.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>maxRows||
        !Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0))throw Error('Invalid or over-bound favorites receipt');
    return result;
  }
  const client=(maxRows:number)=>createD1Db({prepare:binding.prepare.bind(binding),batch:ss=>batch(ss,maxRows)} as AnyD1Database);
  const run=<T>(operation:()=>Promise<T>)=>withD1YouTubeCommit(5000,operation,currentQueryAbortSignal());
  return {
    async find(userId,channelId) {
      userId=identity(userId);channelId=identity(channelId);const db=client(1);
      const [rows]=await run(()=>db.batch([db.select({id:userFavorite.id}).from(userFavorite)
        .where(and(eq(userFavorite.userId,userId),eq(userFavorite.channelId,channelId))).limit(1)]));return rows;
    },
    async stats(userId) {
      userId=identity(userId);const db=client(1);
      const [rows]=await run(()=>db.batch([db.select({max:sql<number|null>`MAX(${userFavorite.displayOrder})`,n:sql<number>`COUNT(*)`})
        .from(userFavorite).where(eq(userFavorite.userId,userId))]));return rows;
    },
    async insert(input) {
      const userId=identity(input.userId),channelId=identity(input.channelId),order=input.displayOrder;
      if(!Number.isInteger(order)||order< -2147483648||order>2147483647)throw Error('Invalid favorite order');
      // The action's count is only advisory under concurrent requests. Admission
      // and insert share this statement so two callers cannot exceed the cap.
      const rows=await run(()=>batch([binding.prepare(`INSERT INTO public__user_favorite(user_id,channel_id,display_order)
        SELECT ?,?,? WHERE (SELECT COUNT(*) FROM (SELECT 1 FROM public__user_favorite WHERE user_id=? LIMIT 1000))<1000
        RETURNING id`).bind(userId,channelId,order,userId)],1));
      if(rows[0]!.results.length===0)throw Error(actionError('actionError.favoriteLimit',{max:MAX_FAVORITES_PER_USER}));
      const row=rows[0]!.results[0];
      if(!row||typeof row!=='object'||!('id' in row)||typeof row.id!=='string'||identity(row.id)!==row.id)throw Error('Invalid favorite insert receipt');
    },
    async remove(userId,id) {
      userId=identity(userId);id=identity(id);const db=client(0);
      await run(()=>db.batch([db.delete(userFavorite).where(and(eq(userFavorite.userId,userId),eq(userFavorite.id,id)))]));
    },
    async reorder(userId,orderedIds) {
      userId=identity(userId);
      if(!Array.isArray(orderedIds)||orderedIds.length>MAX_FAVORITES_PER_USER)throw Error('Invalid favorite id list');
      const encoded=JSON.stringify(orderedIds.map(identity));
      if(utf8.encode(encoded).byteLength>65536)throw Error('Favorite command exceeds64KiB');
      if(!orderedIds.length)return;
      // A grouped JSON list avoids D1's bound-parameter ceiling and preserves
      // CASE WHEN's first matching branch when an id appears more than once.
      await run(()=>batch([binding.prepare(`WITH positions AS MATERIALIZED (
        SELECT value AS id,MIN(CAST(key AS INTEGER)) AS position FROM json_each(?) GROUP BY value
      ) UPDATE public__user_favorite SET display_order=positions.position FROM positions
        WHERE public__user_favorite.id=positions.id AND public__user_favorite.user_id=?`).bind(encoded,userId)],0));
    },
    async list(userId) {
      userId=identity(userId);const db=client(MAX_FAVORITES_PER_USER);
      const [rows]=await run(()=>db.batch([db.select({id:userFavorite.id,channelId:userFavorite.channelId,displayOrder:userFavorite.displayOrder,
        channelSlug:channel.slug,channelDisplayName:channel.displayName,channelAvatarUrl:channel.avatarUrl,
        channelPlatform:channel.primaryPlatform}).from(userFavorite).innerJoin(channel,eq(channel.id,userFavorite.channelId))
        .where(eq(userFavorite.userId,userId)).orderBy(asc(userFavorite.displayOrder)).limit(MAX_FAVORITES_PER_USER+1)]));return rows;
    },
    async listIds(userId) {
      userId=identity(userId);const db=client(MAX_FAVORITES_PER_USER);
      const [rows]=await run(()=>db.batch([db.select({channelId:userFavorite.channelId}).from(userFavorite)
        .where(eq(userFavorite.userId,userId)).limit(MAX_FAVORITES_PER_USER+1)]));return rows;
    },
  };
}
