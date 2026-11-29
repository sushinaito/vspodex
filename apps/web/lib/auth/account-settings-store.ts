import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1AccountSettingsStore} from './d1-account-settings-store';
import {getDb,userProfile,userFavorite,channel,visibleChannel,eq,and,inArray,isNull,sql,type DB} from '@tsukimi/db';
import type {StoredProfile} from './profile-store';

export type ProfilePatch=Partial<Pick<StoredProfile,'displayName'|'statusMessage'|'bio'|'avatarUrl'|'uiLanguage'|'themePreference'|'accentColor'|'oshiChannelId'|'aiSubtitleNoticeAckAt'|'subtitleAppearance'>> & {updatedAt:Date};
export interface CompleteOnboarding {
  profileId:string;
  oshiChannelId:string|null;
  accentColor:string|null;
  followedChannelIds:string[];
  onboardedAt:Date;
  updatedAt:Date;
}
export interface AccountSettingsStore {
  updateProfile(profileId:string,patch:ProfilePatch):Promise<void>;
  eligibleChannels(ids:string[]):Promise<{id:string;accentColor:string|null}[]>;
  hiddenOshi(storedId:string|null):Promise<string|null>;
  completeOnboarding(input:CompleteOnboarding):Promise<boolean>;
  skipOnboarding(profileId:string,onboardedAt:Date,updatedAt:Date):Promise<void>;
}

/** Default stays on the source until the complete website cutover is verified. */
export function getAccountSettingsStore():AccountSettingsStore {
  return getNativeWebStore(createD1AccountSettingsStore)??createPostgresAccountSettingsStore();
}

/** Original action queries. The caller owns Auth, validation, cookies and UI. */
export function createPostgresAccountSettingsStore(db:DB=getDb()):AccountSettingsStore {
  return {
    async updateProfile(profileId,patch) {
      await db.update(userProfile).set(patch).where(eq(userProfile.id,profileId));
    },
    async eligibleChannels(ids) {
      return ids.length ? db.select({id:channel.id,accentColor:channel.accentColor}).from(channel)
        .where(and(visibleChannel,inArray(channel.id,ids))) : [];
    },
    async hiddenOshi(storedId) {
      if(!storedId)return null;
      const rows=await db.select({id:channel.id}).from(channel)
        .where(and(visibleChannel,eq(channel.id,storedId))).limit(1);
      return rows.length>0?null:storedId;
    },
    async completeOnboarding(input) {
      return db.transaction(async tx=>{
        const rows=await tx.update(userProfile).set({oshiChannelId:input.oshiChannelId,accentColor:input.accentColor,
          onboardedAt:input.onboardedAt,updatedAt:input.updatedAt})
          .where(and(eq(userProfile.id,input.profileId),isNull(userProfile.onboardedAt)))
          .returning({id:userProfile.id});
        if(!rows[0])return false;
        if(input.followedChannelIds.length===0)return true;
        const maxRows=await tx.select({max:sql<number|null>`MAX(${userFavorite.displayOrder})`})
          .from(userFavorite).where(eq(userFavorite.userId,input.profileId));
        const firstOrder=(maxRows[0]?.max??-1)+1;
        await tx.insert(userFavorite).values(input.followedChannelIds.map((channelId,index)=>({
          userId:input.profileId,channelId,displayOrder:firstOrder+index,
        }))).onConflictDoNothing({target:[userFavorite.userId,userFavorite.channelId]});
        return true;
      });
    },
    async skipOnboarding(profileId,onboardedAt,updatedAt) {
      await db.update(userProfile).set({onboardedAt,updatedAt})
        .where(and(eq(userProfile.id,profileId),isNull(userProfile.onboardedAt)));
    },
  };
}
