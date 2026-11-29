import type {AnyD1Database} from 'drizzle-orm/d1';
import type {Platform,ClipLanguage,ClipLanguageSource} from '../schema';
import {withD1YouTubeCommit,youtubeAdmissionCalendar} from './youtube-admission';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const clockMS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Clip store reads and writes from the worker (inbox, settlement, ingest, sweep stamps, the daily repairs in
 * clip-maintenance.ts). Each is safe to repeat: the next pass re-reads what it needs, so the bound only has to sit
 * well above Render's D1 round trip (p99 about 1.3 s; 1 s skipped about one push drain in twenty). Reservations
 * that spend YouTube allowance keep 1 s.
 */
export const CLIP_D1_BUDGET_MS=5000;
export interface ClipFallbackReservation {source:'push'|'sweep';units:number;dailyLimit:number}

/** Persistent recovery allowance only, never HTTP authority. The existing
 * parent/process admission, per-channel cap, cooldown and shared per-attempt
 * YouTube permit still apply. A later refusal never refunds this reservation.
 */
export async function reserveClipRssFallback(binding:Binding,input:ClipFallbackReservation,signal?:AbortSignal):Promise<boolean> {
  signal?.throwIfAborted();
  if(!input||!['push','sweep'].includes(input.source)||!Number.isSafeInteger(input.units)||input.units<1||input.units>20
    ||!Number.isInteger(input.dailyLimit)||input.dailyLimit<1||input.dailyLimit>60000)throw new Error('Invalid clip recovery reservation');
  const calendar=youtubeAdmissionCalendar();
  const response=await withD1YouTubeCommit(1000,async()=>await binding.prepare(`WITH requested AS (SELECT ?1 AS day,?2 AS units,?3 AS sweep),
    accounted AS (SELECT CASE WHEN c.strict_since IS NOT NULL AND r.day>=c.strict_since
      THEN coalesce((SELECT ordinary+status FROM public__youtube_admission_day WHERE usage_date=r.day),0)
      ELSE coalesce((SELECT sum(units_used) FROM public__youtube_quota_usage WHERE usage_date=r.day),0) END AS used
      FROM public__youtube_status_control c CROSS JOIN requested r WHERE c.id=1)
    INSERT INTO public__clip_rss_fallback_budget(id,usage_date,units_reserved,sweep_units_reserved,updated_at)
    SELECT 1,r.day,r.units,r.sweep,${clock} FROM requested r CROSS JOIN accounted a
      WHERE a.used+r.units<?4 AND ${clockMS}>=?5 AND ${clockMS}<?6
    ON CONFLICT(id) DO UPDATE SET usage_date=excluded.usage_date,
      units_reserved=CASE WHEN usage_date<excluded.usage_date THEN excluded.units_reserved ELSE units_reserved+excluded.units_reserved END,
      sweep_units_reserved=CASE WHEN usage_date<excluded.usage_date THEN excluded.sweep_units_reserved ELSE sweep_units_reserved+excluded.sweep_units_reserved END,
      updated_at=excluded.updated_at
    WHERE usage_date<excluded.usage_date OR (usage_date=excluded.usage_date AND units_reserved+excluded.units_reserved<=300
      AND sweep_units_reserved+excluded.sweep_units_reserved<=100) RETURNING units_reserved`)
    .bind(calendar.day,input.units,input.source==='sweep'?input.units:0,Math.floor(input.dailyLimit*.75),calendar.lo,calendar.hi).all<{units_reserved:number}>(),signal);
  if(!response.success||!Array.isArray(response.results)||response.results.length>1||(!response.results.length&&response.meta?.changes!==0)
    ||response.results.some((r:{units_reserved:number})=>!Number.isInteger(r.units_reserved)||r.units_reserved<1||r.units_reserved>300))throw new Error('Unknown clip reservation acknowledgement');
  return response.results.length===1;
}

export interface ClipPushEvent {
  id:string;platform:Platform;platformChannelId:string;platformVideoId:string;receivedAt:Date;
  clipChannelId:string;uploadsPlaylistId:string|null;language:ClipLanguage|null;languageSource:ClipLanguageSource|null;
}
const candidates=`SELECT e.id,e.platform,e.platform_channel_id AS platformChannelId,e.platform_video_id AS platformVideoId,
  e.received_at AS receivedAt,cc.id AS clipChannelId,cc.uploads_playlist_id AS uploadsPlaylistId,cc.language,cc.language_source AS languageSource
  FROM public__websub_event e JOIN public__clip_channel cc ON cc.platform=e.platform AND cc.platform_channel_id=e.platform_channel_id AND cc.review_status='approved'
  WHERE e.processed_at IS NULL ORDER BY e.received_at,e.id LIMIT ?`;

/** The source plan processes clip-only rows before shared rows after limiting
 * the global oldest-event queue. Keep that order and coalesce shared nudges in
 * this one batch. No inbox event is settled here and no feed request is made.
 * Callers retain the existing ten-channel/30-second and attribution retry gates.
 */
export async function selectClipPushWork(binding:Binding,limit=200,signal?:AbortSignal):Promise<{events:ClipPushEvent[];nudged:number}> {
  signal?.throwIfAborted();
  if(!Number.isInteger(limit)||limit<1||limit>200)throw new Error('Invalid clip inbox bound');
  const results=await withD1YouTubeCommit(CLIP_D1_BUDGET_MS,async()=>await binding.batch([
    binding.prepare(`SELECT * FROM (${candidates}) c ORDER BY EXISTS(SELECT 1 FROM public__channel_platform_link l
      WHERE l.platform=c.platform AND l.platform_channel_id=c.platformChannelId),c.receivedAt,c.id`).bind(limit),
    binding.prepare(`UPDATE public__channel_platform_link SET last_polled_at=NULL WHERE last_polled_at IS NOT NULL
      AND (platform,platform_channel_id) IN(SELECT platform,platformChannelId FROM (${candidates}))`).bind(limit),
  ]),signal);
  const rows=results[0]?.results as Array<Omit<ClipPushEvent,'receivedAt'>&{receivedAt:string}>;
  const nudged=results[1]?.meta?.changes;
  if(results.length!==2||results.some((r:{success:boolean})=>!r.success)||!Array.isArray(rows)||rows.length>limit||typeof nudged!=='number'||!Number.isInteger(nudged)
    ||nudged<0||nudged>rows.length||new TextEncoder().encode(JSON.stringify(rows)).byteLength>131072)throw new Error('Unknown clip inbox result');
  return {events:rows.map(row=>{
    const receivedAt=new Date(row.receivedAt);
    if(!Number.isFinite(receivedAt.valueOf()))throw new Error('Invalid clip inbox timestamp');
    return {...row,receivedAt};
  }),nudged};
}

/** Only IDs admitted by the existing seen/deferred/expired feed decision may
 * be passed here. Repeat acknowledgement cannot rewrite the first settlement.
 * A lost write acknowledgement stays unknown; the next queue read reconciles it.
 */
export async function settleClipPushEvents(binding:Binding,ids:readonly string[],signal?:AbortSignal):Promise<number> {
  signal?.throwIfAborted();
  if(!Array.isArray(ids)||ids.length>200||ids.some(id=>typeof id!=='string'||!uuid.test(id)))throw new Error('Invalid clip settlement IDs');
  if(!ids.length)return 0;
  const unique=[...new Set(ids.map(id=>id.toLowerCase()))];
  const response=await withD1YouTubeCommit(CLIP_D1_BUDGET_MS,async()=>await binding.prepare(`UPDATE public__websub_event SET processed_at=${clock}
    WHERE processed_at IS NULL AND id IN(SELECT value FROM json_each(?)) RETURNING id`).bind(JSON.stringify(unique)).all<{id:string}>(),signal);
  if(!response.success||!Array.isArray(response.results)||response.results.length!==response.meta?.changes||response.results.length>unique.length
    ||response.results.some((r:{id:string})=>!unique.includes(r.id)))throw new Error('Unknown clip settlement acknowledgement');
  return response.results.length;
}
