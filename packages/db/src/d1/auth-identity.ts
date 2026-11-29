import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from './youtube-admission';

export interface AuthIdentityDeletion {
  authId: string;
  /** Captured application profile UUID, or null before any profile exists. */
  profileId: string | null;
  operationId: string;
}
export interface AuthIdentityTombstone extends AuthIdentityDeletion {
  deletedAt: string;
  /** True while a sealed account above the direct bound still has rows to drain. */
  draining: boolean;
}
/** Read-only view of the target before a deletion: why the captured pair would be refused, if it would. */
export interface AuthIdentityTarget { identityActive: boolean; refusal: string | null }
/**
 * Mirrors `authIdentityDeletionBounds` in scripts/d1-migration/auth-identity-schema.mjs
 * (the auth-identity suite asserts they are equal). `direct`: an account with at
 * most this many descendant rows is deleted in one atomic batch; it covers the
 * sum of every application cap. `step`: a larger account is sealed atomically and
 * drained in steps that each delete at most this many rows.
 */
export const AUTH_DELETION_BOUNDS=Object.freeze({direct:25000,step:5000});
// Receipt ceilings, measured locally with margin (auth-identity.test.mjs): a
// 25,000-row direct deletion reads ~100,000 rows (bounded probe plus ~3 index
// reads per cascaded row) and writes one row per deleted row; a drain step
// writes at most `step` deletions plus share-token clears and bookkeeping.
const RECEIPT={
  find:{reads:100,writes:0},
  delete:{reads:150000,writes:AUTH_DELETION_BOUNDS.direct+100},
  drain:{reads:60000,writes:2*AUTH_DELETION_BOUNDS.step+100},
} as const;
type Mode=keyof typeof RECEIPT;
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v);
function command(value:AuthIdentityDeletion):AuthIdentityDeletion {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3||
    Object.keys(value).some(k=>!['authId','profileId','operationId'].includes(k))||
    !uuid(value.authId)||!uuid(value.operationId)||(value.profileId!==null&&!uuid(value.profileId)))throw Error('Invalid Auth deletion identity command');
  return {authId:value.authId.toLowerCase(),profileId:value.profileId?.toLowerCase()??null,operationId:value.operationId.toLowerCase()};
}
const selection=`SELECT t.auth_id AS authId,t.profile_id AS profileId,t.operation_id AS operationId,t.deleted_at AS deletedAt,
  EXISTS(SELECT 1 FROM app_auth_identity_drain d WHERE d.auth_id=t.auth_id) AS draining FROM app_auth_identity_tombstone t WHERE t.auth_id=? LIMIT 1`;
type Receipt={success?:unknown;results?:unknown;meta?:{rows_read?:unknown;rows_written?:unknown}};
function rows(receipt:unknown,count:number,bound:{reads:number;writes:number}):Record<string,unknown>[][] {
  if(!Array.isArray(receipt)||receipt.length!==count||new TextEncoder().encode(JSON.stringify(receipt)).byteLength>16384||(receipt as Receipt[]).some(r=>
    r?.success!==true||!Array.isArray(r.results)||r.results.length>2||!Number.isSafeInteger(r.meta?.rows_read)||(r.meta!.rows_read as number)<0||
    !Number.isSafeInteger(r.meta?.rows_written)||(r.meta!.rows_written as number)<0)||
    (receipt as Receipt[]).reduce((n,r)=>n+(r.meta!.rows_read as number),0)>bound.reads||(receipt as Receipt[]).reduce((n,r)=>n+(r.meta!.rows_written as number),0)>bound.writes)throw Error('Invalid or over-bound Auth deletion receipt; reconcile original operation');
  return (receipt as Receipt[]).map(r=>r.results as Record<string,unknown>[]);
}

/** Trusted operator/bridge storage only, not a public server action or endpoint.
 * No Auth-admin call, source delivery, polling or automatic retry happens here.
 * The schema atomically validates the captured pair and persists the immutable
 * barrier. An account within AUTH_DELETION_BOUNDS.direct descendants is deleted
 * in that same batch. A larger one is sealed in that batch (identity removed,
 * profile parked out of reach of any sign-in, shares and admin-visible feedback
 * removed) and `drainDeletion` deletes it in bounded steps; `draining` reports
 * which. An unknown write outcome must be reconciled using findDeletion with the
 * SAME immutable command before an operator proceeds with source deletion.
 * Callers pass their own abort signal: this package's D1 code stays free of
 * Node built-ins, so the web wrapper supplies the request's ambient signal.
 */
export function createD1AuthIdentityStore(binding:Pick<AnyD1Database,'prepare'|'batch'>) {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw Error('Native Auth identity binding required');
  const execute=async(input:AuthIdentityDeletion,mode:Mode,signal?:AbortSignal):Promise<AuthIdentityTombstone|null>=>{
    const value=command(input);
    const write=mode==='delete'?[binding.prepare('INSERT INTO app_auth_identity_tombstone(auth_id,profile_id,operation_id) VALUES(?,?,?) ON CONFLICT(auth_id) DO NOTHING').bind(value.authId,value.profileId,value.operationId)]
      :mode==='drain'?[binding.prepare('UPDATE app_auth_identity_drain SET steps=steps+1 WHERE auth_id=? AND profile_id IS ? AND operation_id=?').bind(value.authId,value.profileId,value.operationId)]:[];
    const receipt=await withD1YouTubeCommit(5000,()=>binding.batch([...write,binding.prepare(selection).bind(value.authId)]),signal);
    const found=rows(receipt,write.length+1,RECEIPT[mode]).at(-1)!;
    if(found.length>1)throw Error('Invalid or over-bound Auth deletion receipt; reconcile original operation');
    if(found.length===0){if(mode!=='find')throw Error('Missing committed Auth tombstone; reconcile original operation');return null;}
    const row=found[0]!;
    if(Object.keys(row).length!==5||row.authId!==value.authId||row.profileId!==value.profileId||row.operationId!==value.operationId||
      typeof row.deletedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.deletedAt)||(row.draining!==0&&row.draining!==1)||
      (row.draining===1&&value.profileId===null))throw Error('Auth deletion operation payload or receipt conflict');
    return {authId:value.authId,profileId:value.profileId,operationId:value.operationId,deletedAt:row.deletedAt,draining:row.draining===1};
  };
  return {
    async deleteIdentity(input:AuthIdentityDeletion,signal?:AbortSignal):Promise<AuthIdentityTombstone> {
      return (await execute(input,'delete',signal))!;
    },
    findDeletion(input:AuthIdentityDeletion,signal?:AbortSignal):Promise<AuthIdentityTombstone|null> {return execute(input,'find',signal);},
    /** One bounded drain step for a sealed deletion: deletes at most
     * AUTH_DELETION_BOUNDS.step rows and, once nothing is left, the parked
     * profile. Re-runnable: after completion it is a no-op that writes nothing. */
    async drainDeletion(input:AuthIdentityDeletion,signal?:AbortSignal):Promise<AuthIdentityTombstone> {
      return (await execute(input,'drain',signal))!;
    },
    /** One read-only, indexed batch. It explains a refusal before any write; the
     * tombstone triggers stay the authority and re-check everything atomically. */
    async inspectTarget(input:AuthIdentityDeletion,signal?:AbortSignal):Promise<AuthIdentityTarget> {
      const value=command(input),limit=AUTH_DELETION_BOUNDS.step+1;
      const receipt=await withD1YouTubeCommit(5000,()=>binding.batch([
        binding.prepare('SELECT id FROM public__user_profile WHERE supabase_user_id=? LIMIT 2').bind(value.authId),
        binding.prepare('SELECT supabase_user_id AS authId FROM public__user_profile WHERE id=? LIMIT 1').bind(value.profileId),
        binding.prepare('SELECT 1 AS active FROM app_auth_identity WHERE id=? LIMIT 1').bind(value.authId),
        binding.prepare('SELECT auth_id AS authId FROM app_auth_identity_tombstone WHERE operation_id=? OR auth_id=? LIMIT 2').bind(value.operationId,value.authId),
        binding.prepare(`SELECT (SELECT count(*) FROM (SELECT 1 FROM public__user_feedback WHERE user_id=? LIMIT ${limit}))+(SELECT count(*) FROM (SELECT 1 FROM public__user_playlist WHERE user_id=? AND share_token IS NOT NULL LIMIT ${limit})) AS exposed`).bind(value.profileId,value.profileId),
      ]),signal);
      const [byAuth,byProfile,identity,barriers,exposed]=rows(receipt,5,{reads:2*limit+20,writes:0});
      const profileOfAuth=byAuth!.length?String(byAuth![0]!.id):null,authOfProfile=byProfile!.length?String(byProfile![0]!.authId):null;
      let refusal:string|null=null;
      if(barriers!.length)refusal='a deletion barrier already uses this Auth UUID or operation id under a different command (conflict)';
      else if(byAuth!.length>1)refusal='more than one profile references this Auth UUID';
      else if(value.profileId===null&&profileOfAuth!==null)refusal='profile none was given, but this Auth UUID has a profile (identity pair mismatch)';
      else if(value.profileId!==null&&authOfProfile===null)refusal='the captured profile does not exist (identity pair mismatch)';
      else if(value.profileId!==null&&(authOfProfile!==value.authId||profileOfAuth!==value.profileId))refusal='the captured profile belongs to another Auth UUID (identity pair mismatch)';
      else if(Number(exposed![0]?.exposed)>AUTH_DELETION_BOUNDS.step)refusal=`more than ${AUTH_DELETION_BOUNDS.step} feedback rows and shared playlists exceed the seal bound; no application path produces this (escalate as a data-integrity issue)`;
      return {identityActive:identity!.length===1,refusal};
    },
  };
}
export type D1AuthIdentityStore=ReturnType<typeof createD1AuthIdentityStore>;
