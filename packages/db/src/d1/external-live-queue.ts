import type {AnyD1Database} from 'drizzle-orm/d1';
import type {Platform} from '@tsukimi/platform';
import type {ExternalLiveClaim} from '../external-live';
import type {NativeExternalLiveQueue} from '../external-live-store';
import {reserveD1ExternalTwitch} from './external-twitch-reservation';
import {withD1YouTubeCommit} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clockMs="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const bytes=(value:string)=>new TextEncoder().encode(value).length;
const supported=(platform:unknown):platform is Platform=>platform==='youtube'||platform==='twitch';

/** An acknowledgement authorizes only the exact returned claims. Unknown
 * outcomes retain their leases and never trigger an automatic retry. */
export function createD1ExternalLiveQueue(binding:Binding):NativeExternalLiveQueue {
  async function run(kind:'viewer'|'event'|'claim',person:string|null,platform:Platform|null):Promise<unknown> {
    if((kind!=='claim'&&(!person||!uuid.test(person)))||(platform!==null&&!supported(platform))||(kind==='claim'&&!supported(platform))) throw new Error('Invalid external live queue input');
    const requestId=crypto.randomUUID(),request=JSON.stringify({kind,person,platform});
    const response=await withD1YouTubeCommit(1000,async()=>binding.batch([
      binding.prepare('INSERT INTO app_external_live_command(id,request_id,request) VALUES(1,?,?)').bind(requestId,request),
      binding.prepare('SELECT request_id,wire FROM app_external_live_command WHERE id=1'),
      binding.prepare(`UPDATE app_external_live_command SET final_ms=${clockMs} WHERE id=1`),
    ]));
    const row=response[1]?.results?.[0] as {request_id?:string;wire?:string}|undefined;
    if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||response[1]?.results?.length!==1||row?.request_id!==requestId||typeof row.wire!=='string'||bytes(row.wire)>65536) throw new Error('Unknown external live queue acknowledgement; retain leases');
    return JSON.parse(row.wire) as unknown;
  }
  async function request(kind:'event'|'viewer',person:string,platform:Platform|null) {
    if(await run(kind,person,platform)!==true) throw new Error('Unknown external live demand acknowledgement');
  }
  return {
    externalLiveStorage:'d1',
    request:(person,platform=null)=>request('event',person,platform),
    requestViewer:(person,platform=null)=>request('viewer',person,platform),
    reserveTwitch:options=>reserveD1ExternalTwitch(binding,options),
    async claim(platform) {
      const rows=await run('claim',null,platform);
      // 25 Twitch or eight YouTube claims (#1363: the 25 scheduled CR Cup accounts on a three-minute cadence).
      if(!Array.isArray(rows)||rows.length>(platform==='twitch'?25:8)) throw new Error('Unknown external live claim acknowledgement');
      const seen=new Set<string>();
      for(const row of rows as ExternalLiveClaim[]) {
        if(!row||typeof row!=='object'||!uuid.test(row.external_streamer_id)||!uuid.test(row.lease_token)||row.platform!==platform
          ||typeof row.account_key!=='string'||!row.account_key||[...row.account_key].length>256
          ||typeof row.revision!=='string'||! /^-?\d+$/.test(row.revision)||BigInt(row.revision)<-9223372036854775808n||BigInt(row.revision)>9223372036854775807n
          ||(row.handle!==null&&typeof row.handle!=='string')||(row.current_stream_id!==null&&!uuid.test(row.current_stream_id))
          ||(row.broadcast_id!==null&&typeof row.broadcast_id!=='string')||typeof row.archive_pending!=='boolean'||typeof row.has_pending_archives!=='boolean'||typeof row.viewer_only!=='boolean'||typeof row.archive_only!=='boolean'
          ||(row.video_id!==null&&typeof row.video_id!=='string')||(row.broadcast_status!==null&&!['scheduled','live','ended'].includes(row.broadcast_status))||seen.has(row.external_streamer_id)) throw new Error('Invalid external live claim receipt; retain leases');
        seen.add(row.external_streamer_id);
      }
      return rows as ExternalLiveClaim[];
    },
  };
}
