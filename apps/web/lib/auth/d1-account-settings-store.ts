import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,userProfile,eq,and,isNull,withD1YouTubeCommit,encodeJsonb} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {AccountSettingsStore,ProfilePatch,CompleteOnboarding} from './account-settings-store';

const utf8=new TextEncoder();
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
function identity(value:string) {if(!uuid(value))throw Error('Invalid account identity');return value.toLowerCase();}
function returnedId(value:unknown,id:string) {return value!==null&&typeof value==='object'&&'id' in value&&value.id===id;}
function date(value:Date) {if(!(value instanceof Date)||!Number.isFinite(value.valueOf()))throw Error('Invalid account timestamp');return value;}
function bounded(value:unknown) {if(utf8.encode(encodeJsonb(value)).byteLength>16384)throw Error('Account command exceeds16KiB');}
function ids(values:string[]) {
  if(!Array.isArray(values)||values.length>12)throw Error('At most12onboarding channels');
  return values.map(identity);
}
function patch(input:ProfilePatch):ProfilePatch {
  const textFields=['displayName','statusMessage','bio','avatarUrl','uiLanguage','themePreference','accentColor'] as const;
  const fields=[...textFields,'oshiChannelId','aiSubtitleNoticeAckAt','subtitleAppearance','updatedAt'];
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!fields.includes(k)))throw Error('Invalid profile patch');
  const result={...input,updatedAt:date(input.updatedAt)};
  for(const key of textFields) {
    const value=result[key];
    if(value===undefined)continue;
    if(value!==null&&typeof value!=='string')throw Error('Invalid profile text');
    if(typeof value==='string')result[key]=new TextDecoder().decode(utf8.encode(value));
  }
  if(result.oshiChannelId!=null)result.oshiChannelId=identity(result.oshiChannelId);
  if(result.aiSubtitleNoticeAckAt!=null)date(result.aiSubtitleNoticeAckAt);
  if(result.uiLanguage!==undefined&&!['zh-Hant','zh-Hans','en','ja'].includes(result.uiLanguage))throw Error('Invalid profile locale');
  bounded(result);return result;
}

/** Explicit trusted account binding; no Auth/role authority or source fallback.
 * A D1 atomic batch holds the same first-writer claim as the source row lock. */
export function createD1AccountSettingsStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):AccountSettingsStore {
  const db=createD1Db(binding as AnyD1Database);
  type Statement=ReturnType<typeof binding.prepare>;
  const prepare=(query:{sql:string;params:unknown[]})=>binding.prepare(query.sql).bind(...query.params);
  async function run(statements:Statement[],limits:number[]) {
    return withD1YouTubeCommit(5000,async()=>{
      const receipt=await binding.batch(statements);
      if(!Array.isArray(receipt)||receipt.length!==statements.length||utf8.encode(JSON.stringify(receipt)).byteLength>65536||
        receipt.some((r,i)=>r?.success!==true||!Array.isArray(r.results)||r.results.length>limits[i]!||
          !Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0))throw Error('Invalid or over-bound account receipt');
      return receipt;
    },currentQueryAbortSignal());
  }
  return {
    async updateProfile(profileId,values) {
      const key=identity(profileId),command=patch(values);
      await run([prepare(db.update(userProfile).set(command).where(eq(userProfile.id,key)).toSQL())],[0]);
    },
    async eligibleChannels(values) {
      const keys=ids(values);if(!keys.length)return [];
      const [row]=await run([binding.prepare('SELECT id,accent_color AS accentColor FROM public__channel WHERE is_active=1 AND review_status=\'approved\' AND id IN(SELECT value FROM json_each(?))').bind(JSON.stringify(keys))],[12]);
      const result=row!.results as {id:string;accentColor:string|null}[];
      if(result.some(r=>!uuid(r.id)||!keys.includes(r.id)||(r.accentColor!==null&&typeof r.accentColor!=='string')))throw Error('Invalid eligible channel receipt');
      return result;
    },
    async hiddenOshi(storedId) {
      if(!storedId)return null;const key=identity(storedId);
      const [row]=await run([binding.prepare('SELECT id FROM public__channel WHERE is_active=1 AND review_status=\'approved\' AND id=? LIMIT 1').bind(key)],[1]);
      if(row!.results.some(r=>!returnedId(r,key)))throw Error('Invalid featured channel receipt');
      return row!.results.length?null:storedId;
    },
    async completeOnboarding(input:CompleteOnboarding) {
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['profileId','oshiChannelId','accentColor','followedChannelIds','onboardedAt','updatedAt'].includes(k)))throw Error('Invalid onboarding command');
      const profileId=identity(input.profileId),channels=ids(input.followedChannelIds);
      if(new Set(channels).size!==channels.length||(input.accentColor!==null&&typeof input.accentColor!=='string'))throw Error('Invalid onboarding choices');
      const command={oshiChannelId:input.oshiChannelId===null?null:identity(input.oshiChannelId),accentColor:input.accentColor,onboardedAt:date(input.onboardedAt),updatedAt:date(input.updatedAt)};
      bounded({...command,profileId,channels});
      const claim=prepare(db.update(userProfile).set(command).where(and(eq(userProfile.id,profileId),isNull(userProfile.onboardedAt))).returning({id:userProfile.id}).toSQL());
      const statements=[claim];
      if(channels.length)statements.push(binding.prepare(`INSERT INTO public__user_favorite(user_id,channel_id,display_order)
        SELECT ?,j.value,first_order.n+CAST(j.key AS INTEGER) FROM json_each(?) j
        CROSS JOIN (SELECT COALESCE(MAX(display_order),-1)+1 n FROM public__user_favorite WHERE user_id=?) first_order
        WHERE changes()=1 ON CONFLICT(user_id,channel_id) DO NOTHING`).bind(profileId,JSON.stringify(channels),profileId));
      // changes() is the immediately preceding UPDATE's direct count. D1 batch
      // serializes these statements; a loser never inserts, and an FK/constraint
      // failure in the INSERT rolls back the profile claim as well.
      const result=await run(statements,channels.length?[1,0]:[1]);
      if(result[0]!.results.some(r=>!returnedId(r,profileId)))throw Error('Invalid onboarding claim receipt');
      return result[0]!.results.length===1;
    },
    async skipOnboarding(profileId,onboardedAt,updatedAt) {
      const key=identity(profileId),command={onboardedAt:date(onboardedAt),updatedAt:date(updatedAt)};
      await run([prepare(db.update(userProfile).set(command).where(and(eq(userProfile.id,key),isNull(userProfile.onboardedAt))).toSQL())],[0]);
    },
  };
}
