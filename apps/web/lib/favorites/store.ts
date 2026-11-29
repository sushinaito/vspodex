import {getDb,userFavorite,channel,eq,and,asc,inArray,sql,type DB} from '@tsukimi/db';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1FavoriteStore} from './d1-store';

export const MAX_FAVORITES_PER_USER=1000;
export interface FavoriteInsert {userId:string;channelId:string;displayOrder:number}
export interface StoredFavorite {
  id:string;channelId:string;displayOrder:number;channelSlug:string;
  channelDisplayName:string;channelAvatarUrl:string|null;channelPlatform:'youtube'|'twitch';
}
export interface FavoriteStore {
  find(userId:string,channelId:string):Promise<{id:string}[]>;
  stats(userId:string):Promise<{max:number|null;n:number}[]>;
  insert(input:FavoriteInsert):Promise<void>;
  remove(userId:string,id:string):Promise<void>;
  reorder(userId:string,orderedIds:string[]):Promise<void>;
  list(userId:string):Promise<StoredFavorite[]>;
  listIds(userId:string):Promise<{channelId:string}[]>;
}

/** Source remains the default until the complete website cutover is verified. */
export function getFavoriteStore():FavoriteStore {return getNativeWebStore(createD1FavoriteStore)??createPostgresFavoriteStore();}

/** Original queries; actions retain Auth, intent policy and invalidation. */
export function createPostgresFavoriteStore(db:DB=getDb()):FavoriteStore {
  return {
    async find(userId,channelId) {
      return db.select({id:userFavorite.id}).from(userFavorite)
        .where(and(eq(userFavorite.userId,userId),eq(userFavorite.channelId,channelId))).limit(1);
    },
    async stats(userId) {
      return db.select({max:sql<number|null>`MAX(${userFavorite.displayOrder})`,n:sql<number>`COUNT(*)::int`})
        .from(userFavorite).where(eq(userFavorite.userId,userId));
    },
    async insert(input) {await db.insert(userFavorite).values(input);},
    async remove(userId,id) {
      await db.delete(userFavorite).where(and(eq(userFavorite.userId,userId),eq(userFavorite.id,id)));
    },
    async reorder(userId,orderedIds) {
      if(!orderedIds.length)return;
      const cases=sql.join(orderedIds.map((id,i)=>sql`when ${userFavorite.id} = ${id} then ${i}::int`),sql.raw(' '));
      await db.update(userFavorite).set({displayOrder:sql`case ${cases} end`})
        .where(and(eq(userFavorite.userId,userId),inArray(userFavorite.id,orderedIds)));
    },
    async list(userId) {
      return db.select({id:userFavorite.id,channelId:userFavorite.channelId,displayOrder:userFavorite.displayOrder,
        channelSlug:channel.slug,channelDisplayName:channel.displayName,channelAvatarUrl:channel.avatarUrl,
        channelPlatform:channel.primaryPlatform}).from(userFavorite).innerJoin(channel,eq(channel.id,userFavorite.channelId))
        .where(eq(userFavorite.userId,userId)).orderBy(asc(userFavorite.displayOrder));
    },
    async listIds(userId) {
      return db.select({channelId:userFavorite.channelId}).from(userFavorite).where(eq(userFavorite.userId,userId));
    },
  };
}
