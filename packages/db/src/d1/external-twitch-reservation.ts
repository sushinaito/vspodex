import type {AnyD1Database} from 'drizzle-orm/d1';
import type {TwitchReservation} from '../external-live';
import {withD1YouTubeCommit} from './youtube-admission';
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const reasons=new Set<TwitchReservation>(['admitted','total','viewer','archive','disabled','invalid']);
/** Four pessimistic attempts, committed across every applicable subset. Unknown
 * outcomes cannot authorize dispatch, retry or refund the original reservation. */
export async function reserveD1ExternalTwitch(binding:Binding,options:{viewer:boolean;archive:boolean}):Promise<TwitchReservation>{
 const {viewer,archive}=options;
 if(typeof viewer!=='boolean'||typeof archive!=='boolean')return 'invalid';
 const id=crypto.randomUUID();
 const response=await withD1YouTubeCommit(1000,async()=>binding.batch([
  binding.prepare('INSERT INTO app_external_twitch_reservation(id,request_id,viewer,archive) VALUES(1,?,?,?)').bind(id,Number(viewer),Number(archive)),
  binding.prepare('SELECT request_id,reason FROM app_external_twitch_reservation WHERE id=1'),
  binding.prepare("UPDATE app_external_twitch_reservation SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
 ]));
 const row=response[1]?.results?.[0] as {request_id?:string;reason?:TwitchReservation}|undefined;
 if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||response[1]?.results?.length!==1||row?.request_id!==id||!row.reason||!reasons.has(row.reason))throw new Error('Unknown Twitch reservation acknowledgement; do not retry');
 return row.reason;
}
