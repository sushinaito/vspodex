import type { AnyD1Database } from 'drizzle-orm/d1';
import { withD1YouTubeCommit } from './youtube-admission';

type Binding = Pick<AnyD1Database,'prepare'|'batch'>;
export type CorrectionAdmission = {admitted:true;policy:'durable-separate-v1'} | {
  admitted:false;bucket:'capabilities'|'snapshots'|'corrections'|'rows';
  period:'hour'|'day';limit:number;remaining:number;required:number;retryAt:string;
};
export interface D1CorrectionAdmissionStore {storage:'d1';admit(tool:string,units:number,signal?:AbortSignal):Promise<CorrectionAdmission>}
const tools = ['review_capabilities','review_snapshot','review_classification','review_collaborator','review_twitch_live','review_event_membership','review_create_event'];
const caps = {capabilities:{hour:8,day:64},snapshots:{hour:64,day:256},corrections:{hour:32,day:256},rows:{hour:32,day:768}};
const bytes = (text:string) => new TextEncoder().encode(text).byteLength;

/** One independent, committed admission precedes an editorial operation. A
 * failed/stale operation or lost receipt keeps the debit; there is no replay,
 * refund, new counter initialization, positive cache or background task here.
 */
export function createD1CorrectionAdmissionStore(binding:Binding):D1CorrectionAdmissionStore {
  if (!binding || typeof binding.prepare!=='function' || typeof binding.batch!=='function') throw new Error('Native correction admission binding required');
  return {storage:'d1',async admit(tool,units,signal) {
    const bucket = tool==='review_capabilities'?'capabilities':tool==='review_snapshot'?'snapshots':'corrections';
    if (!tools.includes(tool) || !Number.isSafeInteger(units) ||
        (bucket!=='corrections'?units!==0:tool==='review_create_event'?units<2||units>17:units!==1)) throw new Error('Invalid correction admission');
    signal?.throwIfAborted();
    // The zero-unit preflight of a read (snapshots, capabilities; find_collaborators is admitted as a snapshot) gets
    // 10 s: at 3 s the Render to D1 round trip can time it out, an unknown outcome that latches every reviewer write.
    // An admission that spends units keeps 3 s.
    const budgetMs = units===0 ? 10000 : 3000;
    try {
      const result = await withD1YouTubeCommit(budgetMs,()=>binding.batch([
        binding.prepare("INSERT INTO app_correction_admission(id,tool,units,started_ms)VALUES(1,?,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(tool,units),
        binding.prepare('SELECT admission FROM app_correction_admission WHERE id=1'),
        binding.prepare("UPDATE app_correction_admission SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
      ]),signal);
      if (!Array.isArray(result) || result.length!==3 || bytes(JSON.stringify(result))>2048 || result.some(r=>!r || r.success!==true || !Array.isArray(r.results) || !Number.isSafeInteger(r.meta?.changes) || r.meta.changes<0)) throw new Error('Invalid correction admission receipt');
      const rows = result[1]!.results as {admission?:unknown}[];
      if (rows.length!==1 || typeof rows[0]!.admission!=='string') throw new Error('Missing correction admission receipt');
      const value = JSON.parse(rows[0]!.admission) as CorrectionAdmission;
      if (!value || typeof value!=='object' || Array.isArray(value)) throw new Error('Invalid correction admission outcome');
      if (value.admitted===true && value.policy==='durable-separate-v1' && Object.keys(value).sort().join(',')==='admitted,policy') return value;
      if (value.admitted===false && (value.bucket===bucket || units>0 && value.bucket==='rows') &&
          ['hour','day'].includes(value.period) && value.limit===caps[value.bucket]?.[value.period] &&
          Number.isSafeInteger(value.remaining) && value.remaining>=0 && value.remaining<=value.limit &&
          value.required===(value.bucket==='rows'?units:1) && typeof value.retryAt==='string' &&
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value.retryAt) && Number.isFinite(Date.parse(value.retryAt)) &&
          new Date(value.retryAt).toISOString()===value.retryAt.replace('Z','.000Z') &&
          Object.keys(value).sort().join(',')==='admitted,bucket,limit,period,remaining,required,retryAt') return value;
      throw new Error('Unknown correction admission outcome');
    } catch (cause) {
      throw new Error('Correction admission rejected or unknown; do not replay this attempt',{cause});
    }
  }};
}
