import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit,youtubeAdmissionCalendar} from './youtube-admission';
import {encodeJsonb} from './values';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
export interface YouTubeModeTransition {
  generation:number;
  mode:'legacy'|'fast'|'fallback'|'maintenance';
  paused:boolean;
  drained:boolean;
}
const clockSQL="CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/** Operator-only protocol. Its caller must authorize the operator and obtain
 * real drain evidence before supplying drained=true. It neither drains workers
 * nor grants public HTTP access. The generation compare-and-swap makes a lost
 * acknowledgement non-repeatable; inspect the control row before further work.
 */
export async function setYouTubeStatusMode(binding:Binding,input:YouTubeModeTransition,signal?:AbortSignal):Promise<number> {
  signal?.throwIfAborted();
  if(!input||!Number.isSafeInteger(input.generation)||input.generation<0||input.generation>=Number.MAX_SAFE_INTEGER
    ||!['legacy','fast','fallback','maintenance'].includes(input.mode)||typeof input.paused!=='boolean'||typeof input.drained!=='boolean') {
    throw new Error('Invalid mode transition command');
  }
  const request=encodeJsonb({...input,calendar:youtubeAdmissionCalendar()});
  const response=await withD1YouTubeCommit(5000,async()=>await binding.batch([
    binding.prepare(`INSERT INTO app_youtube_mode_command(id,request,now_ms) VALUES(1,?,${clockSQL})`).bind(request),
    binding.prepare('SELECT result FROM app_youtube_mode_command WHERE id=1'),
    binding.prepare(`UPDATE app_youtube_mode_command SET final_ms=${clockSQL} WHERE id=1`),
  ]) as Array<{success:boolean;results:unknown[]}>,signal);
  if(response.length!==3||response.some(r=>!r.success))throw new Error('Unknown mode transition; inspect before another command');
  const rows=response[1]?.results as Array<{result:number}>;
  if(!Array.isArray(rows)||rows.length!==1||!Number.isSafeInteger(rows[0]?.result)||rows[0]!.result!==input.generation+1) {
    throw new Error('Missing mode transition acknowledgement; inspect before another command');
  }
  return rows[0]!.result;
}
