import type {AnyD1Database} from 'drizzle-orm/d1';
import type {NativeExternalLiveCupWindows} from '../external-live-store';
import {withD1YouTubeCommit} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
/** request_external_live_cup_start's answers (migration 0118). */
export type ExternalLiveEarly='opened'|'closed'|'none'|'live'|'ignored'|'invalid'|'disabled';
/** request_external_live_cup_start's arguments as the native command takes them. */
export interface CupStartRequest {
  /** The identity in canonical form (PostgreSQL's `::uuid` of the argument), or null. */
  person:string|null;
  /** The source's own argument checks, made by the caller: a person, wanted_platform 'youtube',
   * 1-16 host_slugs and a 1-256 character title_pattern. Since 0118 nothing else of them decides. */
  valid:boolean;
  /** The web hint: an answer other than 'opened' falls through to ordinary YouTube viewer interest in the same transaction. */
  viewer:boolean;
}
const OUTCOMES=new Set<ExternalLiveEarly>(['opened','closed','none','live','ignored','invalid','disabled']);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clockMs="CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/**
 * Migration 0118's request_external_live_cup_start on D1: one atomic command
 * that answers and grants exactly as the source function, statement by
 * statement (scripts/d1-migration/external-live-cup-start-schema.mjs). A
 * failed, lost or malformed acknowledgement throws and is never retried: a
 * committed grant is answered as a replay next time.
 */
export function createD1ExternalLiveCupStart(binding:Binding) {
  return {
    async request(input:CupStartRequest):Promise<ExternalLiveEarly> {
      if(!input||typeof input.valid!=='boolean'||typeof input.viewer!=='boolean'
        ||(input.person!==null&&(typeof input.person!=='string'||!uuid.test(input.person)))
        ||(input.valid&&input.person===null)||(input.viewer&&!input.valid)) throw new Error('Invalid cup-start request');
      // Capture the caller's whole request before dispatch.
      const body=JSON.stringify({person:input.person,valid:input.valid,viewer:input.viewer});
      const requestId=crypto.randomUUID();
      const response=await withD1YouTubeCommit(1000,async()=>binding.batch([
        binding.prepare('INSERT INTO app_external_live_cup_start(id,request_id,request) VALUES(1,?,?)').bind(requestId,body),
        binding.prepare('SELECT request_id,outcome FROM app_external_live_cup_start WHERE id=1'),
        binding.prepare(`UPDATE app_external_live_cup_start SET final_ms=${clockMs} WHERE id=1`),
      ]));
      const row=response[1]?.results?.[0] as {request_id?:unknown;outcome?:unknown}|undefined;
      if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||response[1]?.results?.length!==1||row?.request_id!==requestId
        ||!OUTCOMES.has(row.outcome as ExternalLiveEarly)) throw new Error('Unknown external live cup-start acknowledgement; do not retry');
      return row.outcome as ExternalLiveEarly;
    },
  };
}

/**
 * Migration 0118's open_external_live_cup_windows on D1 as the worker calls it
 * (the default instant), with the wrapper's `open`: one atomic command. Its
 * grants are once per account and JST day, so an unknown acknowledgement only
 * loses the count; it throws and is never retried.
 */
export function createD1ExternalLiveCupWindows(binding:Binding):NativeExternalLiveCupWindows {
  return {
    externalLiveStorage:'d1',
    async openCupWindows(signal?:AbortSignal) {
      const requestId=crypto.randomUUID();
      const response=await withD1YouTubeCommit(1000,async()=>binding.batch([
        binding.prepare('INSERT INTO app_external_live_cup_windows(id,request_id) VALUES(1,?)').bind(requestId),
        binding.prepare('SELECT request_id,granted,open FROM app_external_live_cup_windows WHERE id=1'),
        binding.prepare(`UPDATE app_external_live_cup_windows SET final_ms=${clockMs} WHERE id=1`),
      ]),signal);
      const row=response[1]?.results?.[0] as {request_id?:unknown;granted?:unknown;open?:unknown}|undefined;
      if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||response[1]?.results?.length!==1||row?.request_id!==requestId
        ||typeof row.granted!=='number'||!Number.isSafeInteger(row.granted)||row.granted<0||(row.open!==0&&row.open!==1)) throw new Error('Unknown external live cup-window acknowledgement; do not retry');
      return {granted:row.granted,open:row.open===1};
    },
  };
}
