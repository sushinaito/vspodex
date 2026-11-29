import type {AnyD1Database} from 'drizzle-orm/d1';
import {encodeJsonb} from './values';
import {withD1YouTubeCommit} from './youtube-admission';
import {normalizeReviewTimestamp} from './cursor-event';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
/** Private host context, separate from the unchanged named-tool arguments. */
export interface D1ClaudeCorrectionAuthority {logicalRunId:string;runId:string;ownerId:string;workerId:string;generation:string;sourceHash:string;snapshotId:string;catalogHash:string;streamId:string;phase:'scheduled'|'live';hostRevision:string;deadlineMs:number}
function captureClaudeAuthority(source:D1ClaudeCorrectionAuthority):D1ClaudeCorrectionAuthority {
  const keys=['logicalRunId','runId','ownerId','workerId','generation','sourceHash','snapshotId','catalogHash','streamId','phase','hostRevision','deadlineMs'];
  if(!source||typeof source!=='object'||![Object.prototype,null].includes(Object.getPrototypeOf(source)))throw Error('Invalid private Claude correction authority');
  const descriptors=Object.getOwnPropertyDescriptors(source);
  if(Reflect.ownKeys(source).length!==keys.length||keys.some(k=>!descriptors[k]?.enumerable||!Object.hasOwn(descriptors[k]!,'value')))throw Error('Invalid private Claude correction authority');
  const v=Object.fromEntries(keys.map(k=>[k,descriptors[k]!.value]));
  if(!['logicalRunId','runId','ownerId','workerId','streamId'].every(k=>uuid(v[k]))||!['generation','hostRevision'].every(k=>hash(v[k]))||!['sourceHash','catalogHash'].every(k=>typeof v[k]==='string'&&/^[a-f0-9]{64}$/.test(v[k]))||typeof v.snapshotId!=='string'||bytes(v.snapshotId)<1||bytes(v.snapshotId)>128||!['scheduled','live'].includes(v.phase as string)||!Number.isSafeInteger(v.deadlineMs)||(v.deadlineMs as number)<1)throw Error('Invalid private Claude correction authority');
  return Object.freeze(v) as unknown as D1ClaudeCorrectionAuthority;
}
export type NativeCorrectionTool='review_snapshot'|'review_collaborator'|'review_event_membership';
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v:unknown,keys:string):v is Record<string,unknown>=>object(v)&&Object.keys(v).sort().join(',')===keys;
const uuid=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const hash=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{32}$/.test(v);
const nullable=(v:unknown,test:(v:unknown)=>boolean)=>v===null||test(v);
const text=(v:unknown,max:number)=>typeof v==='string'&&bytes(v)<=max;
const statuses=['out_of_scope','stale','unchanged','applied','invalid_identity','identity_not_approved','external_removal_requires_operator','already_linked','invalid_new_chip','oversized_membership','missing_event'];
const validOutcome=(v:unknown)=>exact(v,'changed,status')&&statuses.includes(v.status as string)&&v.changed===(v.status==='applied'?1:0);
function validSnapshot(v:unknown,twitch:boolean):boolean {
  if(exact(v,'changed,status'))return v.status==='out_of_scope'&&v.changed===0;
  if(!exact(v,twitch?'classification,collaborator,host_revision,membership,twitch':'classification,collaborator,host_revision,membership')||!hash(v.host_revision))return false;
  const c=v.classification,m=v.membership,l=v.collaborator;
  if(c!==null&&(!exact(c,'game_canonical,resolved_topic_slug,revision,stream_type')||!hash(c.revision)||!text(c.stream_type,40)||!nullable(c.game_canonical,x=>text(x,400))||!nullable(c.resolved_topic_slug,x=>text(x,200))))return false;
  if(!(exact(m,'status')&&m.status==='oversized_membership')&&(!exact(m,'expected_added_at,expected_added_reason,expected_event_id')||!nullable(m.expected_event_id,uuid)||!nullable(m.expected_added_reason,x=>text(x,200))||!nullable(m.expected_added_at,x=>typeof x==='string'&&normalizeReviewTimestamp(x)===x)))return false;
  if(l!==null&&(!exact(l,'external_streamer_id,matched_channel_id,review_status')||!nullable(l.external_streamer_id,uuid)||!nullable(l.matched_channel_id,uuid)||!['approved','pending','rejected'].includes(l.review_status as string)))return false;
  if(!twitch||v.twitch===null)return true;
  const t=v.twitch;
  if(!exact(t,'broadcaster_id,expected_updated_at,external_streamer_id,handle,live_page,target_external_streamer_id,target_id')||!uuid(t.external_streamer_id)||!text(t.broadcaster_id,128)||!text(t.handle,100)||!nullable(t.target_id,uuid)||!nullable(t.target_external_streamer_id,uuid)||!nullable(t.expected_updated_at,x=>typeof x==='string'&&normalizeReviewTimestamp(x)===x))return false;
  const page=t.live_page;
  return page===null||exact(page,'actual_start_at,id,platform_video_id,status')&&uuid(page.id)&&typeof page.platform_video_id==='string'&&/^[0-9]{1,32}$/.test(page.platform_video_id)&&page.status==='live'&&nullable(page.actual_start_at,x=>typeof x==='string'&&!!normalizeReviewTimestamp(x));
}
/** Live, scheduled, or ended within seven days; mirrors correctionStatusScope in
 * scripts/d1-migration/correction-scope.mjs, which the write triggers use. */
export const CORRECTION_STATUS_SCOPE=(s:string)=>`(${s}.status IN('live','scheduled') OR coalesce((${s}.status='ended' AND substr(replace(coalesce(${s}.actual_end_at,${s}.actual_start_at,${s}.scheduled_start_at),' ','T'),1,19)>=strftime('%Y-%m-%dT%H:%M:%S',substr((strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z'),1,19),'-7 days')),0))`;
const snapshotSql=`WITH input AS(SELECT json(?) request),host AS(
 SELECT s.id,r.host_revision FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_correction_revision r ON r.stream_id=s.id
 WHERE s.id=(SELECT json_extract(request,'$.stream_id') FROM input) AND ${CORRECTION_STATUS_SCOPE('s')} AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved')
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM host) THEN json_object('status','out_of_scope','changed',0) ELSE
 json_object('host_revision',(SELECT host_revision FROM host),'classification',json((SELECT json_object('stream_type',sc.stream_type,'game_canonical',sc.game_canonical,'resolved_topic_slug',sc.resolved_topic_slug,'revision',r.classification_revision)
 FROM public__stream_classification sc JOIN app_correction_revision r ON r.stream_id=sc.stream_id WHERE sc.stream_id=(SELECT id FROM host) AND length(CAST(sc.stream_type AS BLOB))<=40 AND coalesce(length(CAST(sc.game_canonical AS BLOB)),0)<=400 AND coalesce(length(CAST(sc.resolved_topic_slug AS BLOB)),0)<=200)),
 'membership',json(coalesce((SELECT CASE WHEN length(CAST(added_reason AS BLOB))>200 THEN json_object('status','oversized_membership') ELSE json_object('expected_event_id',event_id,'expected_added_reason',added_reason,'expected_added_at',added_at) END FROM public__stream_event_stream WHERE stream_id=(SELECT id FROM host)),json_object('expected_event_id',NULL,'expected_added_reason',NULL,'expected_added_at',NULL))),
 'collaborator',json((SELECT json_object('matched_channel_id',matched_channel_id,'external_streamer_id',external_streamer_id,'review_status',review_status) FROM public__stream_collaborator WHERE stream_id=(SELECT id FROM host) AND raw_name=(SELECT json_extract(request,'$.raw_name') FROM input))),
 'twitch',json((SELECT json_object('external_streamer_id',p.external_streamer_id,'broadcaster_id',p.broadcaster_id,'handle',p.handle,'target_id',current.id,'target_external_streamer_id',current.external_streamer_id,'expected_updated_at',current.updated_at,
 'live_page',json(CASE WHEN ready.id IS NULL THEN NULL ELSE json_object('id',ready.id,'platform_video_id',ready.platform_video_id,'status',ready.status,'actual_start_at',CASE WHEN ready.actual_start_at IS NULL THEN NULL ELSE substr(ready.actual_start_at,1,19)||CASE WHEN substr(ready.actual_start_at,21,6)='000000' THEN '' ELSE '.'||rtrim(substr(ready.actual_start_at,21,6),'0') END||'+00:00' END) END))
 FROM app_correction_twitch_person p LEFT JOIN public__external_stream current ON current.platform='twitch' AND current.platform_video_id=(SELECT json_extract(request,'$.twitch.broadcast_id') FROM input)
 LEFT JOIN public__external_stream ready ON ready.id=p.ready_id WHERE p.external_streamer_id=lower((SELECT json_extract(request,'$.twitch.external_streamer_id') FROM input)) AND EXISTS(SELECT 1 FROM public__stream_collaborator WHERE stream_id=(SELECT id FROM host) AND external_streamer_id=p.external_streamer_id)))) END wire`;

/** Internal typed consumer only. Authentication stays at the existing named MCP
 * boundary; this factory exposes neither arbitrary SQL nor a reviewer DB key.
 * Every mutation is one atomic batch with a final host/deadline fence. Unknown
 * acknowledgements are never replayed; the preceding admission remains spent.
 */
export function createD1CorrectionTools(binding:Binding) {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw new Error('Native correction binding required');
  return {async execute(name:NativeCorrectionTool,input:Record<string,unknown>,signal?:AbortSignal,claudeAuthority?:D1ClaudeCorrectionAuthority):Promise<Record<string,unknown>> {
    if(!['review_snapshot','review_collaborator','review_event_membership'].includes(name))throw new Error('Unsupported native correction');
    const args=JSON.parse(encodeJsonb(input)) as Record<string,unknown>;
    if(Object.hasOwn(args,'_claude'))throw new Error('Private correction authority is not a tool argument');
    if(typeof args.stream_id!=='string')throw new Error('Invalid correction stream');
    args.stream_id=args.stream_id.toLowerCase();
    if(!uuid(args.stream_id))throw new Error('Invalid correction stream');
    if(name!=='review_snapshot'&&!hash(args.host_revision))throw new Error('Invalid correction revision');
    if(name==='review_event_membership') {
      if(!object(args.expected))throw new Error('Invalid expected membership');
      args.expected.expected_added_at=normalizeReviewTimestamp(args.expected.expected_added_at);
      for(const [value,key]of [[args,'event_id'],[args.expected,'expected_event_id']] as const)if(typeof value[key]==='string')value[key]=(value[key] as string).toLowerCase();
    }
    if(claudeAuthority!==undefined){const captured=captureClaudeAuthority(claudeAuthority);if(name!=='review_collaborator'||args.stream_id!==captured.streamId||args.host_revision!==captured.hostRevision)throw Error('Private correction authority mismatch');args._claude=captured;}
    const request=JSON.stringify(args);
    if(bytes(request)>16384)throw new Error('Correction request exceeds16KiB');
    signal?.throwIfAborted();
    try {
      const statements=name==='review_snapshot'?[binding.prepare(snapshotSql).bind(request)]:[
        binding.prepare("INSERT INTO app_correction_tool(id,tool,request,started_ms)VALUES(1,?,?,CAST(unixepoch('subsec') * 1000 AS INTEGER))").bind(name,request),
        binding.prepare("SELECT json_object('status',status,'changed',changed) wire FROM app_correction_tool WHERE id=1"),
        binding.prepare("UPDATE app_correction_tool SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
      ];
      const results=await withD1YouTubeCommit(3000,()=>binding.batch(statements),signal);
      if(!Array.isArray(results)||results.length!==statements.length||bytes(JSON.stringify(results))>4096||results.some(r=>!r||r.success!==true||!Array.isArray(r.results)||!Number.isSafeInteger(r.meta?.changes)||r.meta.changes<0))throw new Error('Invalid correction receipt');
      const rows=results[name==='review_snapshot'?0:1]!.results as {wire?:unknown}[];
      if(rows.length!==1||typeof rows[0]!.wire!=='string')throw new Error('Missing correction receipt');
      const value:unknown=JSON.parse(rows[0]!.wire);
      if(name==='review_snapshot'&&object(value)&&!args.twitch)delete value.twitch;
      if(bytes(JSON.stringify(value))>2048||!(name==='review_snapshot'?validSnapshot(value,!!args.twitch):validOutcome(value)))throw new Error('Invalid correction outcome');
      return value as Record<string,unknown>;
    }catch(cause){throw new Error('Correction rejected or unknown; verify state before any later attempt',{cause});}
  }};
}
