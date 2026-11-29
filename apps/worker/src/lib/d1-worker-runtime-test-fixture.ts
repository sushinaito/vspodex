import {vi} from 'vitest';
import {D1_CATALOG_HASH,POSTGRES_TEXT_PROFILE} from '@tsukimi/db/d1';

// Shared by d1-worker-runtime.test.ts and the entrypoint composition test (index-native-init.test.ts).
export const base={textProfile:POSTGRES_TEXT_PROFILE.id,catalogHash:D1_CATALOG_HASH,snapshotId:'fixture'};
export const ok=(results:unknown[])=>({success:true,results,meta:{changes:0}});

/** A D1 binding that admits the runtime's startup import check and answers the
 * corrections fence proof and the writer lease like D1. `claim` decides the takeover. */
export function startup(claim:()=>Promise<unknown>,options:{fence?:boolean;owner?:unknown;fenceGate?:()=>Promise<void>;runFails?:boolean}={}) {
 const batches:any[]=[],reads:string[]=[],runs:Array<{sql:string;v:unknown[]}>=[];
 const statement=(sql:string,v:unknown[]=[]):any=>({sql,v,bind:(...values:unknown[])=>statement(sql,values),
  all:async()=>sql.includes('_d1_import_state')?ok([{snapshot_id:base.snapshotId,catalog_hash:base.catalogHash}]):ok([]),
  first:async()=>{reads.push(sql);if(sql.includes(' AS in_flight'))return {in_flight:0};return 'owner'in options&&options.owner!==null?{owner:options.owner}:null;},run:async()=>{runs.push({sql,v});if(options.runFails)throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');return ok([]);},raw:async()=>[]});
 const refusal=(code:string)=>Error(`D1_ERROR: ${code}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`);
 const binding={prepare:(sql:string)=>statement(sql),batch:vi.fn(async(list:any[])=>{batches.push(list);const first=list[0];
  if(first.sql.includes('app_correction_fence')){await options.fenceGate?.();if(options.fence===false)return list.map(()=>ok([]));throw refusal(first.v[0]===1?'correction_deadline_passed':'correction_writer_not_owner');}
  // The release batch (revoke, release, prune): recorded as its release statement.
  if(first.sql.startsWith('INSERT INTO app_correction_writer_revoked')){runs.push({sql:list[1].sql,v:list[1].v});if(options.runFails)throw Error('D1 remote operation failed; outcome may have committed; do not automatically retry');return list.map(()=>ok([]));}
  // Like D1, one result per statement.
  if(first.sql.startsWith('UPDATE app_correction_writer')){if(!first.sql.includes('claimed_ms<'))return list.map(()=>ok([]));const r=await claim();return Array.isArray(r)?list.map(()=>ok([])):r;}
  throw Error('unexpected batch');})};
 return {binding:binding as never,batches,reads,runs,refusal};
}
export const writerBatches=(s:ReturnType<typeof startup>)=>s.batches.filter(list=>list[0]?.sql.startsWith('UPDATE app_correction_writer')).map(list=>list[0].sql as string);
