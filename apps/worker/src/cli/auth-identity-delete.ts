import type {AuthIdentityDeletion,AuthIdentityTombstone,D1AuthIdentityStore} from '@tsukimi/db/d1';

/**
 * Operator command for one verified account deletion, D1 first (owner decision
 * 2026-10-01; docs/runbook-account-deletion.md):
 *
 *   tsukimi-worker auth-identity-delete --auth-id <uuid> --profile-id <uuid|none> --operation-id <uuid>
 *
 * Native D1 backend only. It reconciles first: findDeletion with the exact
 * command. A settled, fully drained barrier for it is reported and nothing is
 * written. Then a read-only preflight refuses a mismatched pair, and one atomic
 * batch writes the terminal barrier: an account within the direct bound
 * (25,000 descendant rows, above every application cap) is deleted in that
 * batch; a larger one is sealed there (no sign-in can reach it) and drained in
 * bounded steps of at most 5,000 rows until nothing is left. A rerun of the
 * same command resumes an unfinished drain. An unknown outcome is never
 * retried: the operator reruns the exact command, which reconciles before doing
 * anything else. It never calls Supabase; Auth deletion is the next manual step.
 */
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FLAGS=['--auth-id','--profile-id','--operation-id'] as const;

/** Lower-case UUIDs only, each flag exactly once; profile `none` only before any profile exists. */
export function parseAuthIdentityDeleteArgs(args:readonly string[]):AuthIdentityDeletion {
 const values=new Map<string,string>();
 for(let i=0;i<args.length;i+=2){
  const key=args[i]!,value=args[i+1];
  if(!(FLAGS as readonly string[]).includes(key)||values.has(key)||value===undefined)throw Error('Invalid auth-identity-delete argument; usage: --auth-id <uuid> --profile-id <uuid|none> --operation-id <uuid>');
  values.set(key,value);
 }
 const authId=values.get('--auth-id'),profile=values.get('--profile-id'),operationId=values.get('--operation-id');
 if(!authId||!UUID.test(authId)||!operationId||!UUID.test(operationId)||!profile||(profile!=='none'&&!UUID.test(profile)))throw Error('Invalid auth-identity-delete argument; UUIDs must be lower-case and every flag is required');
 return {authId,profileId:profile==='none'?null:profile,operationId};
}

export type AuthIdentityDeleteStatus='deleted'|'already-deleted';
/** A safety stop per run (5,000,000 rows); a rerun of the same command continues. */
export const AUTH_DELETE_MAX_DRAIN_STEPS=1000;
export async function runAuthIdentityDelete({runtime,args=process.argv.slice(3),signal}:{runtime?:{authIdentity?:D1AuthIdentityStore};args?:string[];signal?:AbortSignal}={}){
 const command=parseAuthIdentityDeleteArgs(args);
 const store=runtime?.authIdentity;
 if(!store)throw Error('Auth identity deletion requires the native D1 backend; before cutover use the PostgreSQL procedure in docs/runbook-account-deletion.md');
 const rerun=`tsukimi-worker auth-identity-delete --auth-id ${command.authId} --profile-id ${command.profileId??'none'} --operation-id ${command.operationId}`;
 const message=(cause:unknown)=>cause instanceof Error?cause.message:String(cause);
 let settled:AuthIdentityTombstone|null;
 try{settled=await store.findDeletion(command,signal);}
 catch(cause){throw new Error(`Auth identity deletion: the reconciliation read failed or the recorded barrier differs (${message(cause)}); nothing new was written. Inspect before any further step; to reconcile, rerun exactly: ${rerun}`,{cause});}
 if(settled&&!settled.draining)return report('already-deleted',settled,0);
 let barrier:AuthIdentityTombstone;
 if(settled)barrier=settled;
 else{
  const target=await store.inspectTarget(command,signal);
  if(target.refusal)throw Error(`Auth identity deletion refused: ${target.refusal}; nothing was written. Recapture the profile UUID by the verified Auth UUID.`);
  try{barrier=await store.deleteIdentity(command,signal);}
  catch(cause){throw new Error(`Auth identity deletion outcome is unknown and it may have committed (${message(cause)}). Do not retry automatically, do not change the operation id, and do not delete the Supabase Auth user yet. Rerun exactly: ${rerun}`,{cause});}
 }
 // Sealed: the barrier is settled and no sign-in reaches the account; drain it.
 let steps=0;
 while(barrier.draining){
  if(steps>=AUTH_DELETE_MAX_DRAIN_STEPS)throw Error(`Auth identity deletion is sealed but still draining after ${steps} steps; nothing is wrong and nothing is reachable. Do not delete the Supabase Auth user yet. Rerun exactly: ${rerun}`);
  try{barrier=await store.drainDeletion(command,signal);steps++;}
  catch(cause){throw new Error(`Auth identity deletion drain step outcome is unknown (${message(cause)}). The barrier is settled and the account is already unreachable, but rows may remain. Do not retry automatically, do not change the operation id, and do not delete the Supabase Auth user yet. Rerun exactly: ${rerun}`,{cause});}
 }
 return report('deleted',barrier,steps);
}

function report(status:AuthIdentityDeleteStatus,barrier:AuthIdentityTombstone,drainSteps:number){
 const result={status,authId:barrier.authId,profileId:barrier.profileId,operationId:barrier.operationId,deletedAt:barrier.deletedAt,drainSteps,
  next:`The D1 barrier is settled and the account's rows are deleted. Now delete Supabase Auth user ${barrier.authId} (docs/runbook-account-deletion.md); until then the request stays pending and the account stays denied in D1.`};
 console.log(JSON.stringify({authIdentityDeletion:result}));
 return result;
}
