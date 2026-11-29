import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from './youtube-admission';
import {postgresLowerSql as fold} from './postgres-lower-sql.mjs';
import {assertPostgresMatchText} from './postgres-trigram';
import {remoteD1Failure} from './remote';
import {CORRECTION_STATUS_SCOPE} from './correction-tools';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const CLOCK="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
/** Approving an identity, or changing the account it points to, can change
 * every chip already linked to it; above this many the reviewer must inspect
 * the chips first (old Cursor rule). */
export const IDENTITY_APPROVAL_IMPACT_LIMIT=16;

export type IdentityPlatform='youtube'|'twitch';
/** Caller-supplied profile. Public links are never supplied: they are derived
 * from the platform and the verified handle or channel id. */
export interface IdentityProfile {
  display_name:string|null;
  aliases:string[];
  platform_handle:string|null;
  platform_channel_id:string|null;
  secondary_platform:IdentityPlatform|null;
  secondary_handle:string|null;
  secondary_channel_id:string|null;
}
export type ExternalIdentityRequest =
  | {action:'create';reason:string;platform:IdentityPlatform;raw_name?:string;value:IdentityProfile;expected_stream?:{stream_id:string;host_revision:string}}
  | {action:'approve';reason:string;external_streamer_id:string;expected_account?:{platform_handle:string|null;platform_channel_id:string|null};expected_stream?:{stream_id:string;host_revision:string;raw_name?:string}}
  | {action:'reject';reason:string;external_streamer_id:string}
  | {action:'update';reason:string;external_streamer_id:string;expected:IdentityProfile;value:IdentityProfile};
export interface ExternalIdentityOutcome {status:string;changed:0|1;external_streamer_id:string|null;review_status:string|null}

const PROFILE_KEYS=['display_name','aliases','platform_handle','platform_channel_id','secondary_platform','secondary_handle','secondary_channel_id'] as const;
const ACCOUNT_KEYS=['platform_handle','platform_channel_id','secondary_platform','secondary_handle','secondary_channel_id'] as const;
const WRITE_COLUMNS=['display_name','aliases','platform_handle','platform_channel_id','channel_url','secondary_platform','secondary_handle','secondary_channel_id','secondary_channel_url'] as const;
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);

/** Platform account formats; a value that fails them is refused before any write.
 * Exported so callers (the instant reviewer) check exactly what the writer stores. */
export const IDENTITY_ACCOUNT_FORMATS:Readonly<Record<IdentityPlatform,{handle:RegExp;channel:RegExp}>>={
  twitch:{handle:/^[A-Za-z0-9_]{1,25}$/,channel:/^[0-9]{1,32}$/},
  youtube:{handle:/^[\p{L}\p{N}._-]{3,100}$/u,channel:/^UC[0-9A-Za-z_-]{22}$/},
};
const FORMATS=IDENTITY_ACCOUNT_FORMATS;
const validAccount=(platform:IdentityPlatform|null,handle:string|null,channel:string|null)=>platform===null
  ? handle===null&&channel===null
  : (handle===null||FORMATS[platform].handle.test(handle))&&(channel===null||FORMATS[platform].channel.test(channel))&&(handle!==null||channel!==null);
/** The only public links this writer stores. */
export function identityChannelUrl(platform:IdentityPlatform|null,handle:string|null,channel:string|null):string|null {
  if(platform==='youtube')return channel?`https://www.youtube.com/channel/${channel}`:handle?`https://www.youtube.com/@${encodeURIComponent(handle)}`:null;
  if(platform==='twitch')return handle?`https://www.twitch.tv/${handle.toLowerCase()}`:null;
  return null;
}
const columns=(platform:IdentityPlatform,p:IdentityProfile):Record<typeof WRITE_COLUMNS[number],string|null>=>({
  display_name:p.display_name,aliases:JSON.stringify(p.aliases),platform_handle:p.platform_handle,platform_channel_id:p.platform_channel_id,
  channel_url:identityChannelUrl(platform,p.platform_handle,p.platform_channel_id),
  secondary_platform:p.secondary_platform,secondary_handle:p.secondary_handle,secondary_channel_id:p.secondary_channel_id,
  secondary_channel_url:identityChannelUrl(p.secondary_platform,p.secondary_handle,p.secondary_channel_id),
});

/** Another identity (any status: a rejected one is never revived) already
 * holding one of these keys in ANY account slot, folded exactly as the
 * identity-key triggers fold them (PostgreSQL lower). ?1 own id (or NULL), ?2 keys. */
const OTHER_KEY_OWNER=`SELECT owner_id FROM app_external_identity_key WHERE owner_id IS NOT ?1
 AND lane IN('raw_name','platform_handle','platform_channel_id','secondary_handle','secondary_channel_id')
 AND value IN(SELECT ${fold('k.value')} FROM json_each(?2) k WHERE k.value IS NOT NULL) LIMIT 1`;
/** A VSPO roster account must be linked as a roster channel, never as an
 * external. Roster handles are stored with a leading @. ?2 accounts. */
const ROSTER_ACCOUNT=`SELECT 1 FROM public__channel_platform_link l, json_each(?2) k WHERE k.value IS NOT NULL
 AND(${fold('l.platform_channel_id')}=${fold('k.value')} OR ${fold("ltrim(l.platform_handle,'@')")}=${fold("ltrim(k.value,'@')")}) LIMIT 1`;
/** First character of the fold, mirroring postgresLowerSql's two branches
 * (ASCII through lower(), otherwise the pinned table). Every pinned mapping is
 * one scalar to one scalar, so equal folds need equal lengths and equal folded
 * first characters: an exact, cheap prefilter (one indexed lookup per name). */
const foldFirst=(v:string)=>`CASE WHEN length(CAST(${v} AS BLOB))=length(${v}) THEN lower(substr(${v},1,1)) ELSE coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=unicode(${v})),substr(${v},1,1)) END`;
const jsonList=(v:string)=>`json_each(CASE WHEN json_valid(${v}) THEN ${v} ELSE '[]' END)`;
/** Display names and aliases of other non-rejected identities and of VSPO members. ?1 own id (or NULL). */
const STORED_NAMES=`SELECT e.display_name v FROM public__external_streamer e WHERE e.id IS NOT ?1 AND e.review_status<>'rejected'
 UNION ALL SELECT x.value FROM public__external_streamer e,${jsonList('e.aliases')} x WHERE e.id IS NOT ?1 AND e.review_status<>'rejected'
 UNION ALL SELECT c.display_name FROM public__channel c UNION ALL SELECT x.value FROM public__channel c,${jsonList('c.aliases')} x`;
/** An alias that names another identity (raw name, handles, display name or
 * aliases of any non-rejected one) or a VSPO member would hijack name matching.
 * Each incoming alias is folded once; a stored name is folded at most once per
 * statement, and only when its length and folded first character match an
 * incoming alias. ?1 own id (or NULL), ?2 aliases. */
const ALIAS_CONFLICT=`WITH inc AS MATERIALIZED(SELECT DISTINCT ${fold('a.value')} f,length(a.value) n FROM json_each(?2) a WHERE a.value IS NOT NULL),
 head AS MATERIALIZED(SELECT DISTINCT n,substr(f,1,1) c FROM inc),
 cand AS MATERIALIZED(SELECT DISTINCT s.v FROM(${STORED_NAMES}) s WHERE length(s.v) IN(SELECT n FROM head) AND (length(s.v),${foldFirst('s.v')}) IN(SELECT n,c FROM head))
 SELECT 1 WHERE EXISTS(SELECT 1 FROM inc JOIN app_external_identity_key k ON k.value=inc.f WHERE k.owner_id IS NOT ?1 AND k.lane IN('raw_name','platform_handle','secondary_handle'))
 OR EXISTS(SELECT 1 FROM cand WHERE ${fold('cand.v')} IN(SELECT f FROM inc))`;
const at=(sql:string,map:Record<string,string>)=>Object.entries(map).reduce((s,[from,to])=>s.replaceAll(from,to),sql);
const keyList=(rawName:string|null,p:IdentityProfile)=>JSON.stringify([rawName,p.platform_handle,p.platform_channel_id,p.secondary_handle,p.secondary_channel_id]);
const accountList=(p:IdentityProfile)=>JSON.stringify([p.platform_handle,p.platform_channel_id,p.secondary_handle,p.secondary_channel_id]);
const same=(a:IdentityProfile,b:IdentityProfile,keys:readonly (keyof IdentityProfile)[]=PROFILE_KEYS)=>keys.every(k=>JSON.stringify(a[k])===JSON.stringify(b[k]));
/** Names and aliases feed the classifier's roster: they must pass the same
 * text check it applies (no NUL, no malformed Unicode). */
const safeText=(values:Array<string|null|undefined>)=>{try{for(const v of values)if(v!=null)assertPostgresMatchText(v);return true;}catch{return false;}};
const safeProfile=(platform:IdentityPlatform,p:IdentityProfile,rawName:string|null)=>p.secondary_platform!==platform
  &&safeText([rawName,p.display_name,...p.aliases,p.platform_handle,p.platform_channel_id,p.secondary_handle,p.secondary_channel_id]);

/** Trigger refusals that leave the database unchanged (the batch rolls back):
 * by message on a native binding, by fixed diagnostic code across the private
 * remote bridge (which redacts database messages). */
const KNOWN_REFUSALS:Array<[RegExp,string]>=[[/external identity unique constraint/,'duplicate_identity'],[/wrong_kamito_account|blocked/i,'blocked_account'],[/secondary_distinct|NUL in external identity/i,'invalid_profile']];
const REMOTE_REFUSALS:Record<string,string>={external_identity_unique:'duplicate_identity',external_identity_blocked:'blocked_account'};
function knownRefusal(error:unknown):string|null {
  for(let e:unknown=error,depth=0;e instanceof Error&&depth<6;e=e.cause,depth++){
    const code=remoteD1Failure(e)?.code;
    if(code&&Object.hasOwn(REMOTE_REFUSALS,code))return REMOTE_REFUSALS[code]!;
    for(const [pattern,status]of KNOWN_REFUSALS)if(pattern.test(e.message))return status;
  }
  return null;
}

/** Guarded external identity review for the corrections writer: create a
 * verified identity, approve or reject a pending one, or update a profile
 * against its exact current values. One atomic batch per write; every write is
 * conditional on the state read in the same batch. */
export async function reviewD1ExternalIdentity(binding:Binding,request:ExternalIdentityRequest,options:{newId?:()=>string}={}):Promise<ExternalIdentityOutcome> {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw new Error('Native correction binding required');
  const run=async(statements:ReturnType<Binding['prepare']>[])=>{
    const results=await withD1YouTubeCommit(3000,()=>binding.batch(statements));
    if(!Array.isArray(results)||results.length!==statements.length||bytes(JSON.stringify(results))>8192||results.some(r=>!r||r.success!==true||!Array.isArray(r.results)))throw new Error('Invalid identity receipt');
    return results.map(r=>r.results as Record<string,unknown>[]);
  };
  const outcome=(status:string,changed:0|1,id:string|null,review:string|null):ExternalIdentityOutcome=>({status,changed,external_streamer_id:id,review_status:review});
  // The reviewed stream (and chip) an identity write depends on, checked in the same transaction as the write.
  const scope:{stream_id:string;host_revision:string;raw_name?:string}|undefined='expected_stream' in request?request.expected_stream:undefined;
  if(scope&&(!uuid(scope.stream_id.toLowerCase())||!/^[0-9a-f]{32}$/.test(scope.host_revision)||scope.raw_name!==undefined&&!safeText([scope.raw_name])))return outcome('invalid_profile',0,null,null);
  // The same host scope as every other correction writer (visible, approved active channel, live, scheduled or
  // recently ended), at the exact host revision the evidence was read at.
  const fresh=(stream:string,revision:string)=>`EXISTS(SELECT 1 FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_correction_revision r ON r.stream_id=s.id
    WHERE s.id=${stream} AND r.host_revision=${revision} AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND ${CORRECTION_STATUS_SCOPE('s')})`;
  try {
    if(request.action==='create'){
      const v=request.value,rawName=request.raw_name??v.display_name;
      if(!rawName||!validAccount(request.platform,v.platform_handle,v.platform_channel_id)||!validAccount(v.secondary_platform,v.secondary_handle,v.secondary_channel_id)||!safeProfile(request.platform,v,rawName))return outcome('invalid_profile',0,null,null);
      const id=(options.newId??(()=>crypto.randomUUID()))().toLowerCase();
      if(!uuid(id))throw new Error('Invalid identity id');
      const c=columns(request.platform,v),keys=keyList(rawName,v),accounts=accountList(v);
      // ?1 id, ?2 raw name, ?3 platform, ?4..?12 columns, ?13 keys, ?14 accounts, ?15 aliases, ?16/?17 expected stream.
      const scopeParams=scope?[scope.stream_id.toLowerCase(),scope.host_revision]:[];
      const [owner,roster,alias,inserted,current]=await run([
        binding.prepare(OTHER_KEY_OWNER).bind(null,keys),
        binding.prepare(ROSTER_ACCOUNT).bind(null,accounts),
        binding.prepare(ALIAS_CONFLICT).bind(null,c.aliases),
        binding.prepare(`INSERT INTO public__external_streamer(id,raw_name,platform,review_status,created_at,updated_at,${WRITE_COLUMNS.join(',')})
          SELECT ?1,?2,?3,'approved',${CLOCK},${CLOCK},${WRITE_COLUMNS.map((_,i)=>`?${i+4}`).join(',')}
          WHERE NOT EXISTS(${at(OTHER_KEY_OWNER,{'?1':'NULL','?2':'?13'})}) AND NOT EXISTS(${at(ROSTER_ACCOUNT,{'?2':'?14'})}) AND NOT EXISTS(${at(ALIAS_CONFLICT,{'?1':'NULL','?2':'?15'})})${scope?` AND ${fresh('?16','?17')}`:''}
          RETURNING id`).bind(id,rawName,request.platform,...WRITE_COLUMNS.map(k=>c[k]),keys,accounts,c.aliases,...scopeParams),
        ...(scope?[binding.prepare(`SELECT ${fresh('?1','?2')} fresh`).bind(...scopeParams)]:[]),
      ]);
      if(inserted!.length===1&&inserted![0]!.id===id)return outcome('applied',1,id,'approved');
      if(scope&&Number(current![0]?.fresh)!==1)return outcome('stale',0,null,null);
      if(owner!.length)return outcome('duplicate_identity',0,String(owner![0]!.owner_id),null);
      if(roster!.length)return outcome('roster_identity',0,null,null);
      if(alias!.length)return outcome('alias_conflict',0,null,null);
      throw new Error('Invalid identity receipt');
    }
    const id=request.external_streamer_id.toLowerCase();
    if(!uuid(id))throw new Error('Invalid identity id');
    if(request.action==='approve'||request.action==='reject'){
      const to=request.action==='approve'?'approved':'rejected';
      const impact=request.action==='approve'?`(SELECT count(*) FROM public__stream_collaborator WHERE external_streamer_id=?1)<=${IDENTITY_APPROVAL_IMPACT_LIMIT}`:'1';
      // An approval may name the account it was checked against: it applies only while the identity still has exactly that account.
      const expected=request.action==='approve'?request.expected_account:undefined;
      if(expected&&!safeText([expected.platform_handle,expected.platform_channel_id]))return outcome('invalid_profile',0,id,null);
      // The account, stream and chip the approval was checked against, numbered from the first free placeholder.
      const guard=(first:number)=>{
        const parts:string[]=[],params:unknown[]=[];let n=first;
        // The account the approval was checked against, with no secondary account it never saw.
        if(expected){parts.push(`platform_handle IS ?${n} AND platform_channel_id IS ?${n+1} AND secondary_platform IS NULL AND secondary_handle IS NULL AND secondary_channel_id IS NULL`);params.push(expected.platform_handle,expected.platform_channel_id);n+=2;}
        if(scope){
          parts.push(fresh(`?${n}`,`?${n+1}`));params.push(scope.stream_id.toLowerCase(),scope.host_revision);
          // The chip it was checked on, still linked and not rejected.
          if(scope.raw_name!==undefined){parts.push(`EXISTS(SELECT 1 FROM public__stream_collaborator WHERE stream_id=?${n} AND raw_name=?${n+2} AND external_streamer_id=?1 AND review_status<>'rejected')`);params.push(scope.raw_name);}
        }
        return {sql:parts.length?parts.join(' AND '):'1',params};
      };
      const read=guard(2),write=guard(3);
      const [current,linked,updated]=await run([
        binding.prepare(`SELECT review_status,coalesce(${read.sql},0) matches_account FROM public__external_streamer WHERE id=?1`).bind(id,...read.params),
        binding.prepare('SELECT count(*) n FROM public__stream_collaborator WHERE external_streamer_id=?1').bind(id),
        binding.prepare(`UPDATE public__external_streamer SET review_status=?2,updated_at=${CLOCK} WHERE id=?1 AND review_status='pending' AND ${impact} AND ${write.sql} RETURNING review_status`).bind(id,to,...write.params),
      ]);
      if(updated!.length===1)return outcome('applied',1,id,to);
      if(!current!.length)return outcome('missing_identity',0,id,null);
      const status=String(current![0]!.review_status);
      if(status!=='pending')return outcome('not_pending',0,id,status);
      if(Number(linked![0]!.n)>IDENTITY_APPROVAL_IMPACT_LIMIT)return outcome('impact_overflow',0,id,status);
      if(Number(current![0]!.matches_account)!==1)return outcome('stale',0,id,status);
      throw new Error('Invalid identity receipt');
    }
    if(request.action!=='update')throw new Error('Unsupported identity action');
    // Expected values are bound as parameters too: text that cannot be stored (NUL,
    // lone surrogates) is refused here, before any encoding, never as a transport failure.
    const e=request.expected;
    if(!safeText([e.display_name,...e.aliases,e.platform_handle,e.platform_channel_id,e.secondary_handle,e.secondary_channel_id]))return outcome('invalid_profile',0,id,null);
    // The platform is immutable; it decides the account formats and the derived links.
    const [found]=await run([binding.prepare('SELECT platform FROM public__external_streamer WHERE id=?1').bind(id)]);
    if(!found!.length)return outcome('missing_identity',0,id,null);
    const platform=found![0]!.platform;
    if(platform!=='youtube'&&platform!=='twitch')return outcome('invalid_profile',0,id,null);
    const v=request.value,primaryUnchanged=same(v,request.expected,['platform_handle','platform_channel_id']);
    // An existing primary account may predate the formats; it can stay as it is, but a new one must be valid.
    if(!(primaryUnchanged||validAccount(platform,v.platform_handle,v.platform_channel_id))||!validAccount(v.secondary_platform,v.secondary_handle,v.secondary_channel_id)||!safeProfile(platform,v,null))return outcome('invalid_profile',0,id,null);
    const c=columns(platform,v),keys=keyList(null,v),accounts=accountList(v);
    if(primaryUnchanged){c.channel_url=null;}
    // ?1 id, ?2..?8 expected profile, ?9..?17 new columns, ?18 keys, ?19 accounts, ?20 aliases.
    const param=(k:typeof WRITE_COLUMNS[number])=>`?${WRITE_COLUMNS.indexOf(k)+9}`;
    const matches=PROFILE_KEYS.map((k,i)=>k==='aliases'?`json(aliases) IS json(?${i+2})`:`${k} IS ?${i+2}`).join(' AND ');
    const noop=PROFILE_KEYS.map(k=>k==='aliases'?`json(aliases) IS json(${param(k)})`:`${k} IS ${param(k)}`).join(' AND ');
    const accountsUnchanged=ACCOUNT_KEYS.map(k=>`${k} IS ${param(k)}`).join(' AND ');
    // An unchanged primary account keeps its stored link.
    const set=WRITE_COLUMNS.map(k=>k==='channel_url'&&primaryUnchanged?'channel_url=channel_url':`${k}=${param(k)}`).join(',');
    const impact=`(${accountsUnchanged} OR (SELECT count(*) FROM public__stream_collaborator WHERE external_streamer_id=?1)<=${IDENTITY_APPROVAL_IMPACT_LIMIT})`;
    const expectedParams=PROFILE_KEYS.map(k=>k==='aliases'?JSON.stringify(request.expected.aliases):request.expected[k]);
    const [current,owner,roster,alias,linked,updated]=await run([
      // A comparison flag, never the stored profile: the receipt stays small whatever the profile holds.
      binding.prepare(`SELECT review_status,coalesce(${matches},0) matches_expected FROM public__external_streamer WHERE id=?1`).bind(id,...expectedParams),
      binding.prepare(OTHER_KEY_OWNER).bind(id,keys),
      binding.prepare(ROSTER_ACCOUNT).bind(null,accounts),
      binding.prepare(ALIAS_CONFLICT).bind(id,c.aliases),
      binding.prepare('SELECT count(*) n FROM public__stream_collaborator WHERE external_streamer_id=?1').bind(id),
      binding.prepare(`UPDATE public__external_streamer SET ${set},updated_at=${CLOCK} WHERE id=?1 AND review_status IN('pending','approved') AND ${matches} AND NOT(${noop}) AND ${impact}
        AND NOT EXISTS(${at(OTHER_KEY_OWNER,{'?2':'?18'})}) AND NOT EXISTS(${at(ROSTER_ACCOUNT,{'?2':'?19'})}) AND NOT EXISTS(${at(ALIAS_CONFLICT,{'?2':'?20'})}) RETURNING review_status`)
        .bind(id,...expectedParams,...WRITE_COLUMNS.map(k=>c[k]),keys,accounts,c.aliases),
    ]);
    if(updated!.length===1)return outcome('applied',1,id,String(updated![0]!.review_status));
    if(!current!.length)return outcome('missing_identity',0,id,null);
    const row=current![0]!,status=String(row.review_status);
    if(status==='rejected')return outcome('identity_rejected',0,id,status);
    if(Number(row.matches_expected)!==1)return outcome('stale',0,id,status);
    if(same(v,request.expected))return outcome('unchanged',0,id,status);
    if(owner!.length)return outcome('duplicate_identity',0,String(owner![0]!.owner_id),null);
    if(roster!.length)return outcome('roster_identity',0,null,null);
    if(alias!.length)return outcome('alias_conflict',0,id,status);
    if(!same(v,request.expected,ACCOUNT_KEYS)&&Number(linked![0]!.n)>IDENTITY_APPROVAL_IMPACT_LIMIT)return outcome('impact_overflow',0,id,status);
    throw new Error('Invalid identity receipt');
  }catch(error){
    const refused=knownRefusal(error);
    if(refused)return outcome(refused,0,null,null);
    throw new Error('Identity review rejected or unknown; verify state before any later attempt',{cause:error});
  }
}
