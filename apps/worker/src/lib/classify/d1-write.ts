import type {AnyD1Database} from 'drizzle-orm/d1';
import {extractEventTags,extractBracketLabels,bracketLabelToEventKey,buildEventSlug,labelAppearsVerbatim,resolveTopicSlug,COLLAB_EVENT_MAX_CHANNELS} from '@tsukimi/db';
import {encodeJsonb,POSTGRES_TEXT_PROFILE,postgresLower,boundedIlikeSql,withD1YouTubeCommit} from '@tsukimi/db/d1';
import {createPreparedD1CollaboratorMatchStore,type CollaboratorNameCatalog} from '../d1-collaborator-match-store';
import {isHostSelfTag,titleTagPrefilterPattern,bracketKeyPrefilterPattern,DEFAULT_PEER_WINDOW_HOURS,MIN_DISTINCT_CHANNELS,MAX_HOST_DOMINANCE,MIN_SHARED_COLLABORATORS,PEER_SCAN_LIMIT,MIN_BRACKET_DISTINCT_CHANNELS,BRACKET_TAG_PREFIX,MIN_EVENT_CHANNELS_FOR_LLM_ATTACH} from '../group-events';
import {ClassificationSchema} from '../llm-classify-stream';
import {planClassificationCollaborators,type ClassificationWriteInput,type ClassificationWriteResult,type ClassificationCollaboratorRow} from './write';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bytes=(value:string)=>new TextEncoder().encode(value).length;
const stamp=(value:Date)=>value.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
// Co-broadcast, as in coBroadcastSql (@tsukimi/db) and the D1 collab-maintenance triggers: a stream's start
// anchor, its real end or start + 6 h, overlapping intervals, and starts within 6 h of each other. Stored stamps
// are fixed-width text, so shifted stamps keep their microseconds and compare as text.
const shift=(value:string,interval:string)=>`(strftime('%Y-%m-%dT%H:%M:%S',substr(${value},1,19)||'Z','${interval}')||substr(${value},20,7)||'Z')`;
const anchorAt=(alias:string)=>`coalesce(${alias}.actual_start_at,${alias}.scheduled_start_at,${alias}.created_at)`;
const endAt=(alias:string)=>`coalesce(${alias}.actual_end_at,${shift(anchorAt(alias),'+6 hours')})`;
const coBroadcast=(aStart:string,aEnd:string,bStart:string,bEnd:string)=>`${aStart}<${bEnd} AND ${bStart}<${aEnd} AND ${aStart} BETWEEN ${shift(bStart,'-6 hours')} AND ${shift(bStart,'+6 hours')}`;
const hash=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');
const operationId=(at:Date)=>{const s=at.valueOf().toString(16).padStart(12,'0');return s.slice(0,8)+'-'+s.slice(8)+'-7'+crypto.randomUUID().slice(15);};
interface Snapshot {generation:string;catalogRevision:number;graphRevision:number;now:string;catalog:CollaboratorNameCatalog|null;targetMatches:number}
interface GroupPlan {eventId:string;reason:string;members:string[];create:null|{slug:string;title:string;tag:string;method:'hashtag'|'bracket';startsAt:string}}
interface Envelope {issuedAt:string;generation:string;catalogRevision:number;graphRevision:number;streamId:string;classification:ClassificationWriteInput['classification'];confidence:number;resolvedSlug:string|null;usedModel:string;collaborators:ClassificationCollaboratorRow[];group:GroupPlan|null;result:ClassificationWriteResult}
export interface PreparedClassification {readonly id:string;readonly requestHash:string;readonly payload:string}
type Read=<T>(sql:string,values?:Array<string|number|null>,cap?:number)=>Promise<T>;
function assertResult(value:unknown):asserts value is ClassificationWriteResult {
  if(!value||typeof value!=='object') throw new Error('Invalid classifier result');
  const result=value as Record<string,unknown>;
  for(const key of ['collaboratorsLinked','collaboratorsPending','externalCollaboratorsLinked','eventsCreated','eventsJoined']) {
    const count=result[key];
    if(typeof count!=='number'||!Number.isSafeInteger(count)||count<0||count>(key.startsWith('events')?1:128)) throw new Error('Invalid classifier result');
  }
  if(!Array.isArray(result.externalIds)||result.externalIds.length>128||result.externalIds.some(id=>typeof id!=='string'||!uuid.test(id))) throw new Error('Invalid classifier result');
}
const catalogSql=`CASE WHEN (SELECT count(*) FROM(SELECT 1 FROM public__channel LIMIT 513))>512
 OR (SELECT count(*) FROM(SELECT 1 FROM public__channel_platform_link LIMIT 2049))>2048
 OR (SELECT count(*) FROM(SELECT 1 FROM public__external_streamer WHERE review_status='approved' LIMIT 8193))>8192 THEN json_object('overflow',1) ELSE json_object(
 'channels',json((SELECT json_group_array(json_object('id',id,'display_name',display_name,'slug',slug,'is_active',json(CASE WHEN is_active=1 THEN 'true' ELSE 'false' END),'aliases',json(aliases),'x_handle',x_handle,'sub_x_handle',sub_x_handle)) FROM(SELECT id,display_name,slug,is_active,aliases,x_handle,sub_x_handle FROM public__channel ORDER BY id))),
 'links',json((SELECT json_group_array(json_object('channel_id',channel_id,'platform_handle',platform_handle)) FROM(SELECT channel_id,platform_handle FROM public__channel_platform_link ORDER BY channel_id,id))),
 'externals',json((SELECT json_group_array(json_object('id',id,'display_name',display_name,'raw_name',raw_name,'aliases',json(aliases),'platform_handle',platform_handle,'review_status',review_status)) FROM(SELECT id,display_name,raw_name,aliases,platform_handle,review_status FROM public__external_streamer WHERE review_status='approved' ORDER BY id)))) END`;

/** No connection creation, implicit PG fallback or activation. A generation and
 * both database-maintained revisions fence every read against the final batch.
 * The catalog cache never substitutes for that transaction-time check. */
export function createD1ClassificationWriter(binding:Binding,options:{textProfile:string}) {
  if(options.textProfile!==POSTGRES_TEXT_PROFILE.id) throw new Error('Unverified classifier text profile');
  let cached:{generation:string;revision:number;catalog:CollaboratorNameCatalog;matcher:ReturnType<typeof createPreparedD1CollaboratorMatchStore>}|undefined;
  async function prepare(source:ClassificationWriteInput):Promise<PreparedClassification> {
    // Capture the model input before the first asynchronous catalog read.
    // Callers may reuse their objects while this preparation is in flight.
    const c={...source.candidate},classification=ClassificationSchema.parse(source.classification);
    for(const key of ['createdAt','scheduledStartAt','actualStartAt','actualEndAt'] as const) {
      const value=c[key];
      if(value!==null) {
        if(!(value instanceof Date)||!Number.isFinite(value.valueOf())) throw new Error('Invalid classifier target time');
        c[key]=new Date(value.valueOf());
      }
    }
    const input={...source,candidate:c,classification,hostHandles:new Set(source.hostHandles)};
    if(!uuid.test(c.id)||!uuid.test(c.channelId)||classification.collaborators.length>128||typeof input.usedModel!=='string'||!input.usedModel||bytes(input.usedModel)>256) throw new Error('Classifier input bound or identity');
    if(bytes(encodeJsonb({candidate:c,classification,usedModel:input.usedModel,hostHandles:[...input.hostHandles]}))>1048576) throw new Error('Classifier input byte bound');
    let remaining=4194304,calls=0;
    const read:Read=async<T>(sql:string,values:Array<string|number|null>=[],cap=1048576):Promise<T>=>{
      if(++calls>64||remaining<1024) throw new Error('Classifier planning bound exceeded');
      const allowed=Math.min(cap,remaining-1024);
      const response=await withD1YouTubeCommit(10000,async()=>await binding.prepare(`WITH payload AS MATERIALIZED(${sql}) SELECT length(CAST(value AS BLOB)) AS bytes,CASE WHEN length(CAST(value AS BLOB))<=? THEN value ELSE NULL END AS payload FROM payload`).bind(...values,allowed).all());
      remaining-=bytes(JSON.stringify(response));
      const row=response.results?.[0] as {bytes?:number;payload?:string|null}|undefined;
      if(!response.success||response.results?.length!==1||!row||typeof row.payload!=='string'||typeof row.bytes!=='number'||row.bytes>allowed||remaining<0) throw new Error('Missing classifier revision or planning response bound/acknowledgement');
      return JSON.parse(row.payload) as T;
    };
    const prior=cached;
    const expected=encodeJsonb(Object.fromEntries(['id','channelId','title','description','gameNameRaw','status','createdAt','scheduledStartAt','actualStartAt','actualEndAt'].map(key=>[key,c[key as keyof typeof c]])));
    // Compare text at its indexed source row; returning descriptions a second
    // time adds egress without strengthening the freshness proof. CASE also
    // withholds an oversized name catalog before it crosses the DB boundary.
    const state=await read<Snapshot>(`WITH expected AS MATERIALIZED(SELECT json(?) AS value),names AS MATERIALIZED(SELECT ${catalogSql} AS value)
      SELECT json_object('generation',generation,'catalogRevision',catalog_revision,'graphRevision',graph_revision,'now',${clock},
      'catalog',CASE WHEN generation=? AND catalog_revision=? THEN NULL ELSE json((SELECT CASE WHEN length(CAST(value AS BLOB))<=1048576 THEN value ELSE json_object('overflow',1) END FROM names)) END,
      'targetMatches',EXISTS(SELECT 1 FROM public__stream s,expected x WHERE s.id=json_extract(x.value,'$.id')
        AND s.channel_id IS json_extract(x.value,'$.channelId') AND s.title IS json_extract(x.value,'$.title')
        AND s.description IS json_extract(x.value,'$.description') AND s.game_name_raw IS json_extract(x.value,'$.gameNameRaw')
        AND s.status IS json_extract(x.value,'$.status') AND substr(s.created_at,1,23) IS substr(json_extract(x.value,'$.createdAt'),1,23)
        AND substr(s.scheduled_start_at,1,23) IS substr(json_extract(x.value,'$.scheduledStartAt'),1,23)
        AND substr(s.actual_start_at,1,23) IS substr(json_extract(x.value,'$.actualStartAt'),1,23)
        AND substr(s.actual_end_at,1,23) IS substr(json_extract(x.value,'$.actualEndAt'),1,23))) AS value FROM app_classify_revision WHERE id=1`,[expected,prior?.generation??'',prior?.revision??-1],1052672);
    if(!uuid.test(state.generation)||!Number.isSafeInteger(state.catalogRevision)||state.catalogRevision<0||!Number.isSafeInteger(state.graphRevision)||state.graphRevision<0||!Number.isFinite(Date.parse(state.now))) throw new Error('Missing classifier generation');
    if(state.targetMatches!==1) throw new Error('Classifier target changed during model request');
    let context=prior;
    if(state.catalog) {
      const matcher=createPreparedD1CollaboratorMatchStore(state.catalog,options.textProfile);
      context={generation:state.generation,revision:state.catalogRevision,catalog:JSON.parse(matcher.catalogJson),matcher};cached=context;
    }
    if(!context||context.generation!==state.generation||context.revision!==state.catalogRevision) throw new Error('Stale classifier catalog');
    const host=context.catalog.channels.find(row=>row.id===c.channelId);
    if(!host||host.display_name!==c.hostName||host.slug!==c.hostSlug) throw new Error('Classifier host changed during model request');
    const currentHandles=new Set(context.catalog.links.filter(row=>row.channel_id===c.channelId&&row.platform_handle!==null).map(row=>postgresLower(row.platform_handle!.replace(/^@/,''))));
    if(currentHandles.size!==input.hostHandles.size||[...currentHandles].some(h=>!input.hostHandles.has(h))) throw new Error('Classifier host handles changed during model request');
    const prepared=await planClassificationCollaborators({...input,classification},context.matcher,async id=>read<string[]>(`SELECT json_group_array(raw_name) AS value FROM(SELECT raw_name FROM public__stream_collaborator WHERE external_streamer_id=? AND review_status='approved' LIMIT 50)`,[id]));
    const group=await planGroup(read,{...input,classification},host,prepared.rows,new Date(state.now));
    prepared.result.eventsCreated=group?.create?1:0;prepared.result.eventsJoined=group&&!group.create?1:0;
    const envelope:Envelope={issuedAt:state.now,generation:state.generation,catalogRevision:state.catalogRevision,graphRevision:state.graphRevision,streamId:c.id,classification,confidence:Math.fround(classification.overallConfidence),resolvedSlug:resolveTopicSlug(classification.game.canonicalName),usedModel:input.usedModel,
      collaborators:prepared.rows.map(row=>({...row,matchScore:row.matchScore===null?null:Math.fround(row.matchScore),confidence:Math.fround(row.confidence)})),group,result:prepared.result};
    const payload=encodeJsonb(envelope);
    if(bytes(payload)>1048576||bytes(JSON.stringify(envelope.result))>8192) throw new Error('Prepared classifier command bound');
    return Object.freeze({id:operationId(new Date(state.now)),requestHash:await hash(payload),payload});
  }
  async function commit(command:PreparedClassification):Promise<ClassificationWriteResult> {
    if(!command||typeof command.payload!=='string'||bytes(command.payload)>1048576||await hash(command.payload)!==command.requestHash||!uuid.test(command.id)||command.id[14]!=='7') throw new Error('Invalid classifier command payload or hash');
    const input=JSON.parse(command.payload) as Envelope,at=new Date(input.issuedAt);
    assertResult(input.result);
    if(!Number.isFinite(at.valueOf())||command.id.replaceAll('-','').slice(0,12)!==at.valueOf().toString(16).padStart(12,'0')) throw new Error('Invalid classifier command time');
    const response=await withD1YouTubeCommit(10000,async()=>await binding.batch([
      binding.prepare(`DELETE FROM app_classify_operation WHERE id IN(SELECT id FROM app_classify_operation WHERE expires_at<=${clock} ORDER BY expires_at LIMIT 256)`),
      binding.prepare(`INSERT INTO app_classify_operation(id,request_hash,input,expires_at,created_at)VALUES(?,?,?,?,${clock}) ON CONFLICT(id) DO UPDATE SET request_hash=NULL WHERE request_hash<>excluded.request_hash`).bind(command.id,command.requestHash,command.payload,stamp(new Date(at.valueOf()+600000))),
      binding.prepare('SELECT request_hash,result FROM app_classify_operation WHERE id=?').bind(command.id),
    ]));
    const row=response[2]?.results?.[0] as {request_hash?:string;result?:string}|undefined;
    if(response.length!==3||response.some((r:{success:boolean})=>!r.success)||row?.request_hash!==command.requestHash||typeof row.result!=='string'||bytes(row.result)>8192) throw new Error('Unknown classifier outcome; retain original command');
    const result:unknown=JSON.parse(row.result);
    assertResult(result);
    if(encodeJsonb(result)!==encodeJsonb(input.result)) throw new Error('Classifier receipt does not match original command');
    return result;
  }
  return {classificationStorage:'d1' as const,prepare,commit,async write(input:ClassificationWriteInput) {
    const command=await prepare(input);
    try{return await commit(command);}catch(cause){throw Object.assign(new Error('Classifier write unacknowledged; retain '+command.id+': '+String(cause)),{cause,command});}
  }};
}

/** Explicit native queries and domain plans, not a transaction/SQL emulator. */
async function planGroup(read:Read,input:ClassificationWriteInput,host:CollaboratorNameCatalog['channels'][number],rows:ClassificationCollaboratorRow[],now:Date):Promise<GroupPlan|null> {
  const c=input.candidate,classification=input.classification;
  const existing=await read<string|null>(`SELECT coalesce((SELECT json_quote(event_id) FROM public__stream_event_stream WHERE stream_id=?),'null') AS value`,[c.id]);
  if(existing) return null;
  const since=stamp(new Date(now.valueOf()-DEFAULT_PEER_WINDOW_HOURS*3600000));
  type Hit={id:string;total:number;fromHost:number;channels:number};
  const event=async(tag:string)=>read<Hit|null>(`SELECT coalesce((SELECT json_object('id',e.id,'total',(SELECT count(*) FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id=e.id),'fromHost',(SELECT count(*) FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id=e.id AND s.channel_id=?),'channels',(SELECT count(DISTINCT s.channel_id) FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id=e.id)) FROM public__stream_event e WHERE event_tag=? LIMIT 1),'null') AS value`,[c.channelId,tag]);
  const allowed=(h:Hit)=>h.total===0||(h.fromHost+1)/(h.total+1)<=MAX_HOST_DOMINANCE;
  const attach=(h:Hit,reason:string):GroupPlan=>({eventId:h.id,reason,members:[c.id],create:null});
  const create=async(key:string,title:string,tag:string,method:'hashtag'|'bracket',members:string[],reason:string):Promise<GroupPlan>=>{
    const starts=c.actualStartAt??c.scheduledStartAt??c.createdAt,base=buildEventSlug(key,starts);
    const candidates=[base,...Array.from({length:998},(_,i)=>base+'-'+(i+2))];
    const used=new Set(await read<string[]>(`SELECT json_group_array(slug) AS value FROM public__stream_event WHERE slug IN(SELECT value FROM json_each(?))`,[JSON.stringify(candidates)]));
    const slug=candidates.find(value=>!used.has(value))??base+'-'+now.valueOf();
    return {eventId:crypto.randomUUID(),reason,members,create:{slug,title,tag,method,startsAt:stamp(starts)}};
  };
  type Peer={id:string;channelId:string;title:string;gameCanonical?:string|null};
  for(const tag of extractEventTags(c.title).filter(tag=>!isHostSelfTag(tag,host.display_name,host.aliases?.filter((s):s is string=>s!==null)??null))) {
    const hit=await event(tag);
    if(hit){if(allowed(hit))return attach(hit,'hashtag:'+tag);continue;}
    // Hosted D1 caps LIKE/GLOB patterns at 50 bytes; long tags fall back to a folded filter. Peers are re-checked below.
    const tagFilter=boundedIlikeSql('title',titleTagPrefilterPattern(tag));
    const candidates=await read<Peer[]>(`SELECT json_group_array(json_object('id',id,'channelId',channel_id,'title',title)) AS value FROM(SELECT id,channel_id,title FROM public__stream WHERE created_at>? AND id<>? AND channel_id<>? AND ${tagFilter.sql} ORDER BY created_at DESC,id LIMIT ${PEER_SCAN_LIMIT})`,[since,c.id,c.channelId,...tagFilter.params]);
    const peers=candidates.filter(row=>extractEventTags(row.title).includes(tag)),counts=new Map<string,number>([[c.channelId,1]]);
    for(const peer of peers) counts.set(peer.channelId,(counts.get(peer.channelId)??0)+1);
    if(counts.size<MIN_DISTINCT_CHANNELS||Math.max(...counts.values())/(peers.length+1)>MAX_HOST_DOMINANCE)continue;
    return create(tag,tag,tag,'hashtag',[c.id,...peers.map(p=>p.id)],'hashtag:'+tag);
  }
  const keys=new Map<string,string>();
  for(const label of extractBracketLabels(c.title)){const key=bracketLabelToEventKey(label,classification.game.canonicalName);if(key&&!isHostSelfTag(key,host.display_name,host.aliases?.filter((s):s is string=>s!==null)??null)&&!keys.has(key))keys.set(key,label);}
  for(const [key,label]of keys){
    const tag=BRACKET_TAG_PREFIX+key,hit=await event(tag);if(hit){if(allowed(hit))return attach(hit,'bracket:'+key);continue;}
    const keyFilter=boundedIlikeSql('s.title',bracketKeyPrefilterPattern(key));
    const candidates=await read<Peer[]>(`SELECT json_group_array(json_object('id',id,'channelId',channel_id,'title',title,'gameCanonical',game_canonical)) AS value FROM(SELECT s.id,s.channel_id,s.title,sc.game_canonical FROM public__stream s LEFT JOIN public__stream_classification sc ON sc.stream_id=s.id WHERE s.created_at>? AND s.id<>? AND s.channel_id<>? AND s.is_hidden=0 AND s.title GLOB '*[【〖「『［◤]*' AND ${keyFilter.sql} ORDER BY s.created_at DESC,s.id LIMIT ${PEER_SCAN_LIMIT})`,[since,c.id,c.channelId,...keyFilter.params]);
    const peers=candidates.filter(row=>extractBracketLabels(row.title).some(label=>bracketLabelToEventKey(label,row.gameCanonical??null)===key));
    if(new Set([c.channelId,...peers.map(p=>p.channelId)]).size<MIN_BRACKET_DISTINCT_CHANNELS)continue;
    return create(key,label,tag,'bracket',[c.id,...peers.map(p=>p.id)],'bracket:'+key);
  }
  if(classification.eventName&&classification.streamType!=='watchalong'&&labelAppearsVerbatim(classification.eventName,c.title,c.description)){
    const key=bracketLabelToEventKey(classification.eventName,classification.game.canonicalName);
    if(key&&!isHostSelfTag(key,host.display_name,host.aliases?.filter((s):s is string=>s!==null)??null)) {const hit=await event(BRACKET_TAG_PREFIX+key);if(hit&&hit.channels>=MIN_EVENT_CHANNELS_FOR_LLM_ATTACH&&allowed(hit))return attach(hit,'eventname:'+key);}
  }
  const overlap=await read<{id:string;shared:number}|null>(`WITH proposed AS(SELECT value,row_number()OVER(PARTITION BY json_extract(value,'$.rawName') ORDER BY cast(key AS INTEGER)) AS ordinal FROM json_each(?)),
    stream_collabs AS(SELECT matched_channel_id AS channel FROM public__stream_collaborator WHERE stream_id=? AND matched_channel_id IS NOT NULL AND review_status='approved'
      UNION SELECT json_extract(p.value,'$.matchedChannelId') FROM proposed p WHERE p.ordinal=1 AND json_extract(p.value,'$.matchedChannelId') IS NOT NULL AND json_extract(p.value,'$.reviewStatus')='approved' AND NOT EXISTS(SELECT 1 FROM public__stream_collaborator sc WHERE sc.stream_id=? AND sc.raw_name=json_extract(p.value,'$.rawName'))),
    me AS(SELECT ${anchorAt('s')} AS anchor_at,${endAt('s')} AS end_at FROM public__stream s WHERE s.id=?),
    sizes AS(SELECT m.event_id,count(DISTINCT s.channel_id) AS channels FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id JOIN public__stream_event e ON e.id=m.event_id WHERE e.ends_at IS NULL GROUP BY m.event_id),
    members AS(SELECT DISTINCT m.event_id,s.channel_id FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id JOIN public__stream_event e ON e.id=m.event_id JOIN sizes z ON z.event_id=m.event_id JOIN me WHERE e.ends_at IS NULL AND z.channels<=? AND ${coBroadcast('me.anchor_at','me.end_at',anchorAt('s'),endAt('s'))})
    SELECT coalesce((SELECT json_object('id',event_id,'shared',shared) FROM(SELECT m.event_id,count(DISTINCT c.channel) AS shared FROM stream_collabs c JOIN members m ON m.channel_id=c.channel GROUP BY m.event_id HAVING count(DISTINCT c.channel)>=${MIN_SHARED_COLLABORATORS} ORDER BY shared DESC,m.event_id LIMIT 1)),'null') AS value`,[JSON.stringify(rows),c.id,c.id,c.id,COLLAB_EVENT_MAX_CHANNELS]);
  return overlap?{eventId:overlap.id,reason:'collab_overlap_existing:'+overlap.shared+'_shared',members:[c.id],create:null}:null;
}
