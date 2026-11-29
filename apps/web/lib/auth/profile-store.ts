import {getDb,userProfile,userRoleAssignment,eq,type DB} from '@tsukimi/db';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1ProfileStore} from './d1-profile-store';

export type StoredProfile=typeof userProfile.$inferSelect;
export type ProfileIdentity=Pick<StoredProfile,'id'|'onboardedAt'>;
export type ProfileInsert=Pick<StoredProfile,'supabaseUserId'|'username'|'displayName'> &
  Partial<Pick<StoredProfile,'avatarUrl'|'uiLanguage'|'statusMessage'|'onboardedAt'>>;
export interface ProfileStore {
  load(authId:string):Promise<{profile:StoredProfile;role:'admin'|'moderator'|null}[]>;
  find(authId:string):Promise<ProfileIdentity[]>;
  insert(values:ProfileInsert,conflict?:'any'|'auth'):Promise<ProfileIdentity[]>;
  refreshLocale(profileId:string,locale:string):Promise<void>;
}
export function getProfileStore():ProfileStore {return getNativeWebStore(createD1ProfileStore)??createPostgresProfileStore();}

/** Existing source queries, behind one explicitly selected account store.
 * Construct only after Auth succeeds; there is no profile cache or role input. */
export function createPostgresProfileStore(db:DB=getDb()):ProfileStore {
  return {
    async load(authId) {
      return db.select({profile:userProfile,role:userRoleAssignment.role}).from(userProfile)
        .leftJoin(userRoleAssignment,eq(userRoleAssignment.userId,userProfile.id))
        .where(eq(userProfile.supabaseUserId,authId));
    },
    async find(authId) {
      return db.select({id:userProfile.id,onboardedAt:userProfile.onboardedAt})
        .from(userProfile).where(eq(userProfile.supabaseUserId,authId)).limit(1);
    },
    async insert(values,conflict='any') {
      return db.insert(userProfile).values(values)
        .onConflictDoNothing(conflict==='auth'?{target:userProfile.supabaseUserId}:undefined)
        .returning({id:userProfile.id,onboardedAt:userProfile.onboardedAt});
    },
    async refreshLocale(profileId,locale) {
      await db.update(userProfile).set({uiLanguage:locale}).where(eq(userProfile.id,profileId));
    },
  };
}
