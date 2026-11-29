import type {AnyD1Database} from 'drizzle-orm/d1';
import {buildEventSlug} from '@tsukimi/db';
import {POSTGRES_TEXT_PROFILE,postgresLower,assertPostgresMatchText,withD1YouTubeCommit} from '@tsukimi/db/d1';
import type {NativeCollaboratorMaintenanceStore} from './collaborator-maintenance-store';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bytes=(s:string)=>new TextEncoder().encode(s).length;
const MAX_ROWS=1024,MAX_BYTES=1048576;
type GraphRow={id:string;channelId:string;anchor:string;graph:string[]};
type Graph={generation:string;revision:number;rows:GraphRow[]};
type Action={streamId:string;eventId:string;reason:string;event?:{slug:string;title:string;startsAt:string}};
const orphans="public__stream s WHERE s.status IN ('live','scheduled') AND s.is_hidden=0 AND NOT EXISTS(SELECT 1 FROM public__stream_event_stream m WHERE m.stream_id=s.id)";
const graphSql="WITH payload AS MATERIALIZED(SELECT CASE WHEN (SELECT count(*) FROM(SELECT 1 FROM "+orphans+" LIMIT 1025))>1024 THEN json_object('overflow',1) ELSE json_object("+
 "'generation',generation,'revision',graph_revision,'rows',json((SELECT json_group_array(json_object('id',id,'channelId',channel_id,'anchor',anchor,'graph',json(graph))) FROM("+
 "SELECT s.id,s.channel_id,coalesce(s.actual_start_at,s.scheduled_start_at,s.created_at) anchor,"+
 "json_insert((SELECT json_group_array(matched_channel_id) FROM(SELECT matched_channel_id FROM public__stream_collaborator sc WHERE sc.stream_id=s.id AND sc.review_status='approved' AND sc.matched_channel_id IS NOT NULL AND sc.matched_channel_id<>s.channel_id ORDER BY matched_channel_id)),'$[#]',s.channel_id) graph "+
 "FROM "+orphans+" ORDER BY s.id)))) END AS wire FROM app_classify_revision WHERE id=1) "+
 "SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=1048576 THEN wire END wire FROM payload WHERE EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?)";
// Host channel handles for the referencing streams, so the source's host-handle
// exclusion (lower(p.platform_handle)=lower(r.platformHandle)) runs here: the
// trigger's case-class GLOB exceeded D1's 50-byte LIKE/GLOB pattern limit for
// handles of 13+ characters and failed the whole `known` batch (2026-10-08).
// One ordered row per stream and host link (a stream without links still has
// one), so the same text taken again inside the write batch changes with any
// stream.channel_id change or host-link insertion, update or deletion.
const hostSnapshot="(SELECT json_group_array(json_array(id,channel_id,link_id,platform,handle)) FROM(SELECT s.id,s.channel_id,l.id link_id,l.platform,l.platform_handle handle "+
 "FROM public__stream s LEFT JOIN public__channel_platform_link l ON l.channel_id=s.channel_id WHERE s.id IN(SELECT value FROM json_each(?)) ORDER BY s.id,l.id))";
const hostSnapshotSql="WITH payload AS MATERIALIZED(SELECT "+hostSnapshot+" wire) "+
 "SELECT length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=262144 THEN wire END wire FROM payload WHERE EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?)";
function validateGraph(value:unknown):asserts value is Graph {
 const g=value as Graph;
 if(!g||!uuid.test(g.generation)||!Number.isSafeInteger(g.revision)||g.revision<0||!Array.isArray(g.rows)||g.rows.length>MAX_ROWS)throw Error('Invalid maintenance graph bound/acknowledgement');
 const ids=new Set<string>();
 for(const row of g.rows){
  if(!uuid.test(row.id)||!uuid.test(row.channelId)||ids.has(row.id)||typeof row.anchor!=='string'||!Number.isFinite(Date.parse(row.anchor))||!Array.isArray(row.graph)||row.graph.length<1||row.graph.some(v=>!uuid.test(v)))throw Error('Invalid maintenance graph row');
  ids.add(row.id);
 }
}
/** Four RPCs at most per sweep: one graph, then atomic pair/forward/reverse
 * phases. A changed graph rejects preparation; an uncertain commit stops. */
export function createD1CollaboratorMaintenanceStore(binding:Binding,options:{textProfile:string}):NativeCollaboratorMaintenanceStore {
 if(options.textProfile!==POSTGRES_TEXT_PROFILE.id)throw Error('Unverified collaborator maintenance text profile');
 async function command(phase:string,input:Record<string,unknown>={},host?:{streams:string;snapshot:string}):Promise<number>{
  const requestId=crypto.randomUUID(),request=JSON.stringify({phase,profile:options.textProfile,...input});
  if(bytes(request)>(phase==='known'?262144:MAX_BYTES))throw Error('Maintenance command byte bound');
  // With a host snapshot, the command row (and so every trigger) exists only
  // when the snapshot read earlier still holds inside this batch.
  const admit=host
   ?binding.prepare('INSERT INTO app_collab_maintenance(id,request_id,request)SELECT 1,?,? WHERE '+hostSnapshot+'=?').bind(requestId,request,host.streams,host.snapshot)
   :binding.prepare('INSERT INTO app_collab_maintenance(id,request_id,request)VALUES(1,?,?)').bind(requestId,request);
  const out=await withD1YouTubeCommit(5000,async()=>binding.batch([
   admit,
   binding.prepare('SELECT request_id,applied FROM app_collab_maintenance WHERE id=1'),
   binding.prepare("UPDATE app_collab_maintenance SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
  ]));
  if(host&&out.length===3&&out.every((v:{success:boolean})=>v.success)&&out[0]?.meta?.changes===0&&out[1]?.results?.length===0&&out[2]?.meta?.changes===0)
   throw Error('Stale host handle snapshot; nothing applied, no automatic retry');
  const row=out[1]?.results?.[0] as {request_id?:string;applied?:number}|undefined;
  if(out.length!==3||out.some((v:{success:boolean})=>!v.success)||out[1]?.results?.length!==1||row?.request_id!==requestId||!Number.isSafeInteger(row.applied)||row.applied!<0||row.applied!>MAX_ROWS||bytes(JSON.stringify(out[1].results))>16384)throw Error('Unknown maintenance acknowledgement; do not retry');
  return row.applied!;
 }
 return {
  collaboratorMaintenanceStorage:'d1',
  async sweepCollabOverlapEvents(){
   const out=await withD1YouTubeCommit(5000,async()=>binding.prepare(graphSql).bind(options.textProfile).all());
   const row=out.results?.[0] as {bytes?:number;wire?:string}|undefined;
   if(!out.success||out.results?.length!==1||typeof row?.wire!=='string'||row.bytes!==bytes(row.wire)||row.bytes>MAX_BYTES)throw Error('Maintenance graph byte bound/acknowledgement');
   const graph:unknown=JSON.parse(row.wire);validateGraph(graph);
   if(graph.rows.length<2)return 0;
   // The source GROUP BY has no ordering guarantee. Pin D1's greedy tie
   // order to UUID, preserving the source pair policy and duplicate counts.
   const assigned=new Map<string,string>(),actions:Action[]=[];
   for(let i=0;i<graph.rows.length;i++){
    const a=graph.rows[i]!;
    if(a.graph.length<2)continue;
    const channels=new Set(a.graph);
    for(let j=i+1;j<graph.rows.length;j++){
     const b=graph.rows[j]!;
     if(b.graph.length<2||a.channelId===b.channelId)continue;
     // Source counts each entry on the right; do not deduplicate that graph.
     const shared=b.graph.reduce((n,c)=>n+Number(channels.has(c)),0);
     if(shared<2)continue;
     const ea=assigned.get(a.id),eb=assigned.get(b.id);
     if(ea&&eb)continue;
     const eventId=ea??eb??crypto.randomUUID();
     let event:Action['event'];
     if(!ea&&!eb){
      const time=new Date(a.anchor);
      event={slug:buildEventSlug('collab-'+a.id.slice(0,8),time),title:'Collab event ('+time.toISOString().slice(0,10)+')',startsAt:time.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z')};
     }
     for(const stream of [a,b])if(!assigned.has(stream.id)){
      actions.push({streamId:stream.id,eventId,reason:'collab_overlap:'+shared+'_shared',...(event?{event}:{})});
      assigned.set(stream.id,eventId);event=undefined;
     }
    }
   }
   let count=0;
   if(actions.length)count+=await command('pair',{generation:graph.generation,revision:graph.revision,actions,slugFallbackMs:Date.now()});
   count+=await command('forward');count+=await command('reverse');return count;
  },
  attachReverseNamedOrphans:()=>command('reverse'),
  async recomputeEventTiming(eventId){
   if(!uuid.test(eventId))throw Error('Invalid maintenance event ID');
   await command('timing',{eventId});
  },
  async linkKnownExternalReferences(references){
   if(references.length>250)throw Error('Known external reference bound');
   if(!references.length)return 0;
   const refs=references.map(r=>{
    if(!uuid.test(r.streamId)||!['youtube','twitch'].includes(r.platform))throw Error('Invalid known external reference');
    assertPostgresMatchText(r.rawName);
    for(const value of [r.platformHandle,r.platformChannelId])if(value!==null)assertPostgresMatchText(value);
    return {streamId:r.streamId,rawName:r.rawName,platform:r.platform,platformHandle:r.platformHandle,platformChannelId:r.platformChannelId,
     handleKey:r.platformHandle===null?null:postgresLower(r.platformHandle),
     channelKey:r.platformChannelId===null?null:postgresLower(r.platformChannelId),
     // No handle pattern reaches the trigger (its GLOB is NULL, never true);
     // the host-handle exclusion below replaces it.
     handleGlob:null};
   });
   // The command's byte bound, enforced before any I/O; `kept` below is a subset.
   if(bytes(JSON.stringify({phase:'known',profile:options.textProfile,refs}))>262144)throw Error('Maintenance command byte bound');
   const hostHandles=new Set<string>();
   let host:{streams:string;snapshot:string}|undefined;
   if(refs.some(r=>r.handleKey!==null)){
    const streams=[...new Set(refs.filter(r=>r.handleKey!==null).map(r=>r.streamId))].sort();
    const out=await withD1YouTubeCommit(5000,async()=>binding.prepare(hostSnapshotSql).bind(JSON.stringify(streams),options.textProfile).all());
    const row=out.results?.[0] as {bytes?:number;wire?:string}|undefined;
    if(!out.success||out.results?.length!==1||typeof row?.wire!=='string'||row.bytes!==bytes(row.wire)||row.bytes>262144)throw Error('Host handle read bound/acknowledgement');
    const links:unknown=JSON.parse(row.wire);
    if(!Array.isArray(links)||links.length>4096)throw Error('Host handle read bound/acknowledgement');
    const requested=new Set(streams);
    for(const link of links as unknown[]){
     if(!Array.isArray(link)||link.length!==5)throw Error('Invalid host handle row');
     const [streamId,channelId,linkId,platform,handle]=link as unknown[];
     if(typeof streamId!=='string'||!requested.has(streamId)||typeof channelId!=='string'||!uuid.test(channelId)||(linkId!==null&&(typeof linkId!=='string'||!uuid.test(linkId)))||
      (platform!==null&&typeof platform!=='string')||(handle!==null&&typeof handle!=='string'))throw Error('Invalid host handle row');
     if(typeof platform!=='string'||typeof handle!=='string')continue;
     assertPostgresMatchText(handle);
     hostHandles.add(streamId+'\u0000'+platform+'\u0000'+postgresLower(handle));
    }
    host={streams:JSON.stringify(streams),snapshot:row.wire};
   }
   const kept=refs.filter(r=>r.handleKey===null||!hostHandles.has(r.streamId+'\u0000'+r.platform+'\u0000'+r.handleKey));
   // Nothing to write: the result already holds at the snapshot read.
   if(!kept.length)return 0;
   return command('known',{refs:kept},host);
  },
 };
}
