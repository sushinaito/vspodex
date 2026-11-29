import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,userProfile,userRoleAssignment,eq,and,sql,withD1YouTubeCommit,encodeJsonb} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {ProfileStore,ProfileInsert} from './profile-store';

const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
const locales=['zh-Hant','zh-Hans','en','ja'];
const bytes=(v:unknown)=>new TextEncoder().encode(JSON.stringify(v)).byteLength;
const identity=(v:string)=>{if(!uuid(v))throw Error('Invalid profile identity');return v.toLowerCase();};
// A profile sealed for deletion keeps its rows until drained. Sessions never
// resolve it, whatever Auth UUID is presented (not only because Supabase issues
// version-4 IDs and the parking key is version 8).
const sessionVisible=(key:string)=>and(eq(userProfile.supabaseUserId,key),sql`NOT EXISTS(SELECT 1 FROM app_auth_identity_drain d WHERE d.profile_id=${userProfile.id})`);
function insertValues(values:ProfileInsert,conflict:string) {
  if(!values||typeof values!=='object'||Array.isArray(values)||!['any','auth'].includes(conflict)||
    Object.keys(values).some(k=>!['supabaseUserId','username','displayName','avatarUrl','uiLanguage','statusMessage','onboardedAt'].includes(k))||
    typeof values.username!=='string'||typeof values.displayName!=='string'||
    (values.avatarUrl!==undefined&&values.avatarUrl!==null&&typeof values.avatarUrl!=='string')||
    (values.statusMessage!==undefined&&values.statusMessage!==null&&typeof values.statusMessage!=='string')||
    (values.uiLanguage!==undefined&&!locales.includes(values.uiLanguage))||
    (values.onboardedAt!=null&&(!(values.onboardedAt instanceof Date)||!Number.isFinite(values.onboardedAt.valueOf()))))throw Error('Invalid profile insert');
  const command={...values,supabaseUserId:identity(values.supabaseUserId)};
  // The source driver's UTF-8 wire replaces an unpaired surrogate. In
  // particular, the existing display-name slice can cut an emoji in half.
  // Preserve those stored bytes without changing the shared signup policy.
  for(const key of ['username','displayName','avatarUrl','statusMessage'] as const){
    const value=command[key];
    if(typeof value==='string')command[key]=new TextDecoder().decode(new TextEncoder().encode(value));
  }
  if(new TextEncoder().encode(encodeJsonb(command)).byteLength>16384)throw Error('Profile input exceeds16KiB');
  return command;
}

/** Trusted account storage only. Supabase verifies identity before the caller
 * uses this store. D1 does not replace Auth or grant roles from user metadata.
 * Every operation is one bounded native statement; uncertain writes never retry.
 */
export function createD1ProfileStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):ProfileStore {
  return profileStore(binding);
}

/** Trusted server callback capability. Only the existing successful Supabase
 * exchange may supply verifiedAuthId. Never construct this from request data.
 * Admission is atomic with profile insertion, absent from ordinary sessions. */
export function createD1CallbackProfileStore(binding:Pick<AnyD1Database,'prepare'|'batch'>,verifiedAuthId:string):ProfileStore {
  return profileStore(binding,identity(verifiedAuthId));
}

function profileStore(binding:Pick<AnyD1Database,'prepare'|'batch'>,verifiedAuthId?:string):ProfileStore {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw Error('Native profile binding required');
  const database=(admitAuthId?:string)=>createD1Db({
    prepare:binding.prepare.bind(binding),
    async batch(statements) {
      const prelude=admitAuthId===undefined?[]:[binding.prepare('INSERT INTO app_auth_identity(id) VALUES(?) ON CONFLICT(id) DO NOTHING').bind(admitAuthId)];
      const receipt=await binding.batch([...prelude,...statements]);
      if(!Array.isArray(receipt)||receipt.length!==1+prelude.length||bytes(receipt)>65536||receipt.some(r=>r?.success!==true||!Array.isArray(r.results)||r.results.length>2||
        !Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0))throw Error('Invalid or over-bound profile receipt');
      return receipt.slice(prelude.length);
    },
  } as AnyD1Database);
  const db=database();
  const run=<T>(operation:()=>Promise<T>)=>withD1YouTubeCommit(5000,operation,currentQueryAbortSignal());
  return {
    async load(authId) {
      const key=identity(authId);
      const [rows]=await run(()=>db.batch([db.select({profile:userProfile,role:userRoleAssignment.role}).from(userProfile)
        .leftJoin(userRoleAssignment,eq(userRoleAssignment.userId,userProfile.id))
        .where(sessionVisible(key)).limit(3)]));
      return rows;
    },
    async find(authId) {
      const key=identity(authId);
      const [rows]=await run(()=>db.batch([db.select({id:userProfile.id,onboardedAt:userProfile.onboardedAt})
        .from(userProfile).where(sessionVisible(key)).limit(1)]));
      return rows;
    },
    async insert(values,conflict='any') {
      const command=insertValues(values,conflict);
      if(verifiedAuthId!==undefined&&command.supabaseUserId!==verifiedAuthId)throw Error('Verified callback identity mismatch');
      const writer=verifiedAuthId===undefined?db:database(verifiedAuthId);
      const [rows]=await run(()=>writer.batch([writer.insert(userProfile).values(command)
        .onConflictDoNothing(conflict==='auth'?{target:userProfile.supabaseUserId}:undefined)
        .returning({id:userProfile.id,onboardedAt:userProfile.onboardedAt})]));
      return rows;
    },
    async refreshLocale(profileId,locale) {
      const key=identity(profileId);if(!locales.includes(locale))throw Error('Invalid profile locale');
      await run(()=>db.batch([db.update(userProfile).set({uiLanguage:locale}).where(eq(userProfile.id,key))]));
    },
  };
}
