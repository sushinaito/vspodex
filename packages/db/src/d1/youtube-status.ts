import type {AnyD1Database} from 'drizzle-orm/d1';
import type {YouTubeStatusObservation} from '@tsukimi/platform';
import {encodeJsonb} from './values';
import {withD1YouTubeCommit} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const bytes=(value:string)=>new TextEncoder().encode(value).byteLength;

/** The provider returns UTC ISO timestamps. Retain PostgreSQL's microsecond
 * precision rather than passing evidence through a millisecond Date DTO.
 * Non-finite provider evidence is ignored just as by the source SQL function.
 */
export function canonicalYouTubeStatusTimestamp(value:string|null):string|null {
  if(value===null||value==='infinity'||value==='-infinity')return null;
  if(typeof value!=='string'||value.length>128)throw new Error('Invalid status timestamp');
  const m=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(value);
  if(!m||m[1]!.startsWith('0000'))throw new Error('Invalid status timestamp');
  const base=Date.parse(m[1]+'Z');
  if(!Number.isFinite(base)||new Date(base).toISOString().slice(0,19)!==m[1])throw new Error('Invalid status timestamp');
  const fraction=m[2]??'';
  let micro=Number(fraction.slice(0,6).padEnd(6,'0'));
  const rest=fraction.slice(6);
  const digit=Number(rest[0]);
  if(rest&&(digit>5||(digit===5&&(/[1-9]/.test(rest.slice(1))||micro%2===1))))micro++;
  return new Date(base+Math.floor(micro/1_000_000)*1000).toISOString().slice(0,19)+'.'+String(micro%1_000_000).padStart(6,'0')+'Z';
}
/** Migration 0107: ends an eligible visible row whose video can no longer be
 * shown publicly and hides it as upstream_gone. No top-level start. */
export type YouTubeStatusWithdrawalItem={video:string;channel:string;
  withdrawn:{reason:'ended';start:string;end:string}|{reason:'absent';end:string}};
export type YouTubeStatusApplyItem=YouTubeStatusObservation|YouTubeStatusWithdrawalItem;
type Encoded={video:string;channel:string;start:string|null;end:string|null;archive:boolean}
  |{video:string;channel:string;withdrawn:{reason:'ended'|'absent';start:string|null;end:string}};

/** PostgreSQL casts both withdrawn times before judging the item: an unparsable
 * time fails the batch, while a missing or non-finite one only invalidates it.
 * An item the source skips before reading any row is dropped here, and the
 * trigger re-checks the canonical fields it receives.
 */
function withdrawal(video:string,channel:string,withdrawn:Record<string,unknown>):Encoded|null {
  const time=(value:unknown)=>value===undefined||value===null ? {present:false,value:null}
    : {present:true,value:canonicalYouTubeStatusTimestamp(value as string)};
  const start=time(withdrawn.start),end=time(withdrawn.end),reason=withdrawn.reason;
  if(end.value===null)return null;
  if(reason==='ended')return start.value!==null&&end.value>=start.value ? {video,channel,withdrawn:{reason,start:start.value,end:end.value}} : null;
  return reason==='absent'&&!start.present ? {video,channel,withdrawn:{reason,start:null,end:end.value}} : null;
}
function identity(generation:number,frame:number|null) {
  if(!Number.isSafeInteger(generation)||generation<0||
    (frame!==null&&(!Number.isSafeInteger(frame)||frame<0)))throw new Error('Invalid status generation/frame');
}
async function command(binding:Binding,request:string,timeoutMs:number,signal?:AbortSignal):Promise<number> {
  if(bytes(request)>65_536)throw new Error('Status command exceeds 64 KiB');
  const results=await withD1YouTubeCommit(timeoutMs,async()=>await binding.batch([
    binding.prepare('INSERT INTO app_youtube_status_write(id,request) VALUES(1,?)').bind(request),
    binding.prepare('SELECT changed FROM app_youtube_status_write WHERE id=1'),
    binding.prepare(`UPDATE app_youtube_status_write SET final_ms=${clockSQL} WHERE id=1`),
  ]) as Array<{success:boolean;results:unknown[]}>,signal);
  if(results.length!==3||results.some(r=>!r.success))throw new Error('Unknown status commit; do not retry');
  const rows=results[1]?.results as Array<{changed:number}>;
  if(!Array.isArray(rows)||rows.length!==1||!Number.isInteger(rows[0]?.changed)||rows[0]!.changed<0||rows[0]!.changed>100)
    throw new Error('Missing status commit acknowledgement; do not retry');
  return rows[0]!.changed;
}

/** Monotonic evidence, history and outbox share one independent committed batch.
 * Repeated entries are applied in source video/input order; no high-rank collapse
 * may silently discard an intermediate live notification. No HTTP or auto-retry.
 * Withdrawals (0107) share the batch and count like any other applied change.
 */
export async function applyYouTubeStatus(binding:Binding,generation:number,observations:readonly YouTubeStatusApplyItem[],frame:number|null,signal?:AbortSignal):Promise<number> {
  identity(generation,frame);signal?.throwIfAborted();
  if(!Array.isArray(observations)||observations.length>100)throw new Error('Invalid status batch');
  const items=observations.flatMap((item):Encoded[]=>{
    if(!item||typeof item.video!=='string'||typeof item.channel!=='string'||bytes(item.video)>2048||bytes(item.channel)>2048)throw new Error('Invalid status observation');
    // Like jsonb_typeof(item->'withdrawn')='object': it wins over any other field.
    const withdrawn:unknown=(item as {withdrawn?:unknown}).withdrawn;
    if(withdrawn!==null&&typeof withdrawn==='object'&&!Array.isArray(withdrawn)) {
      const encoded=withdrawal(item.video,item.channel,withdrawn as Record<string,unknown>);
      return encoded ? [encoded] : [];
    }
    const observation=item as YouTubeStatusObservation;
    if(typeof observation.archive!=='boolean')throw new Error('Invalid status observation');
    let start=canonicalYouTubeStatusTimestamp(observation.start),end=canonicalYouTubeStatusTimestamp(observation.end);
    if(observation.end==='infinity'||observation.end==='-infinity'){start=null;end=null;}
    return [{video:item.video,channel:item.channel,start,end,archive:observation.archive}];
  });
  return command(binding,encodeJsonb({kind:'apply',generation,frame,items}),3000,signal);
}

/** Complete only the admitted finite maintenance frame, including a final
 * database-clock fence before COMMIT. A failed/late acknowledgement is not proof
 * of recovery and never opens a generation or changes the observer mode.
 */
export async function completeYouTubeStatusReconcile(binding:Binding,generation:number,frame:number,signal?:AbortSignal):Promise<boolean> {
  identity(generation,frame);signal?.throwIfAborted();
  return (await command(binding,encodeJsonb({kind:'complete',generation,frame,items:[]}),1000,signal))===1;
}
