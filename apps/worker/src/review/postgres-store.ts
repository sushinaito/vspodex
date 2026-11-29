import postgres from 'postgres';
import {performance} from 'node:perf_hooks';
import {twitchLiveUpsertSql} from './twitch-live-sql';
import {createDiscoveryService,type Bundle} from './discovery';
import {CursorReportOnly} from './cursor-contracts';
import {CURSOR_READ_TABLES,CURSOR_READ_ENUMS,CURSOR_REVIEW_GRANTS} from '@tsukimi/db/d1';
import {postgresCursorRequest,postgresScheduledRequest,POSTGRES_IDENTITY_FIELDS,type PostgresReviewerRequest,type PostgresHost,type PostgresMutation} from './postgres-contracts';
import type {McpOAuthSession} from './mcp-oauth';

export interface PostgresReviewerOptions {mode?:'write'|'report-only';ready?:boolean;/** Trusted composition/test CA, never an HTTP request field. */tlsCa?:string}
export type PostgresResponseSerializer=(response:Readonly<{protocol:PostgresReviewerRequest['protocol'];result:unknown}>)=>string;
export interface PostgresReviewerStore {call(input:unknown):Promise<unknown>;close():Promise<void>}
export interface PostgresReviewerWireStore extends PostgresReviewerStore {
  /** Trusted transport only; write this exact precommit-charged JSON wire. */
  callWire(input:unknown,serializeResponse:PostgresResponseSerializer):Promise<string>;
}
export type ReviewerControlQuery=(statement:string,args?:unknown[])=>Promise<postgres.RowList<postgres.Row[]>>;
export interface PostgresReviewerPrivateStore extends PostgresReviewerWireStore {
  /** Trusted fixed-operation adapters only. No HTTP schema exposes this query
   * closure; it uses this store's existing pool and transaction/role guards. */
  controlTransaction<T>(work:(query:ReviewerControlQuery)=>Promise<T>):Promise<T>;
}
export interface PostgresReviewerAuthorizedStore extends PostgresReviewerPrivateStore {
  /** Verified native OAuth proof is a trusted third argument, never a tool
   * input field. Holds authoritative catalog locks through product commit. */
  callWireAuthorized(input:unknown,serializeResponse:PostgresResponseSerializer,session:McpOAuthSession):Promise<string>;
}
type Role='cursor_batch_reviewer'|'grok_second_pass';
// Fixed frozen-v1 cache query, with only psql bindings changed to typed parameters.
const reverseCacheSql=String.raw`WITH host AS (
      SELECT s.*,ARRAY(SELECT a FROM unnest(c.aliases) a WHERE length(a) BETWEEN 2 AND 40 LIMIT 8) AS aliases
      FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
      WHERE s.id=$1::uuid AND NOT s.is_hidden AND c.is_active AND c.review_status='approved'
        AND coalesce(s.actual_start_at,s.scheduled_start_at) BETWEEN now()-interval '24 hours' AND now()+interval '24 hours'
        AND s.status IN ('live','scheduled','ended')
    ), peers AS (
      SELECT p.id,left(p.platform_video_id,64) AS platform_video_id,left(p.title,256) AS title,p.updated_at
      FROM public.stream p JOIN public.channel c ON c.id=p.channel_id CROSS JOIN host h
      WHERE p.id<>h.id AND p.channel_id<>h.channel_id AND NOT p.is_hidden AND c.is_active AND c.review_status='approved'
        AND coalesce(p.actual_start_at,p.scheduled_start_at) BETWEEN coalesce(h.actual_start_at,h.scheduled_start_at)-interval '3 hours'
          AND coalesce(h.actual_start_at,h.scheduled_start_at)+interval '3 hours'
        AND (EXISTS(SELECT 1 FROM public.stream_collaborator sc WHERE sc.stream_id=h.id
            AND sc.matched_channel_id=p.channel_id AND sc.review_status='approved')
          OR public.reverse_collaborator_mentions(p.title,h.aliases))
      ORDER BY coalesce(p.actual_start_at,p.scheduled_start_at) DESC LIMIT 7
    ), peer_names AS (
      SELECT sc.external_streamer_id,jsonb_path_query_array(jsonb_agg(DISTINCT jsonb_build_object('videoId',p.platform_video_id,'title',p.title,
        'observedAt',p.updated_at)),'$[0 to 1]') AS evidence
      FROM peers p JOIN public.stream_collaborator sc ON sc.stream_id=p.id
      JOIN public.external_streamer e ON e.id=sc.external_streamer_id
      WHERE sc.review_status='approved' AND e.review_status='approved'
        AND public.reverse_collaborator_mentions(p.title,ARRAY[sc.raw_name]||e.aliases)
      GROUP BY sc.external_streamer_id
    ), recent AS (
      SELECT jsonb_build_object('identity',jsonb_build_object('id',e.id,'name',left(coalesce(e.display_name,e.raw_name),64),
        'youtube',CASE WHEN e.platform='youtube' THEN left(e.platform_channel_id,64) WHEN e.secondary_platform='youtube' THEN left(e.secondary_channel_id,64) END),
        'platform',es.platform,'peer',coalesce(pn.evidence,'[]'::jsonb),
        'video',jsonb_build_object('id',left(es.platform_video_id,64),'channelId',CASE WHEN e.platform='youtube' THEN left(e.platform_channel_id,64) ELSE left(e.secondary_channel_id,64) END,
        'title',coalesce(left(es.title,256),''),
        'start',coalesce(es.actual_start_at,es.scheduled_start_at),'startKind',CASE WHEN es.actual_start_at IS NOT NULL THEN 'actual' ELSE 'scheduled' END,
        'end',es.actual_end_at,
        'status',es.status,'observedAt',es.last_polled_at,'public',true)
        ||public.reverse_collaborator_excerpt(es.description,h.aliases)) AS item
      FROM public.external_stream es JOIN public.external_streamer e ON e.id=es.external_streamer_id
      CROSS JOIN host h LEFT JOIN peer_names pn ON pn.external_streamer_id=e.id
      WHERE e.review_status='approved' AND es.platform IN ('youtube','twitch') AND es.last_polled_at>now()-interval '2 days'
        AND NOT EXISTS(SELECT 1 FROM public.stream_collaborator rejected WHERE rejected.stream_id=h.id
          AND rejected.external_streamer_id=e.id AND rejected.review_status='rejected')
        AND coalesce(es.actual_start_at,es.scheduled_start_at) BETWEEN coalesce(h.actual_start_at,h.scheduled_start_at)-interval '6 hours'
          AND coalesce(h.actual_start_at,h.scheduled_start_at)+interval '6 hours'
        AND coalesce(es.actual_end_at,coalesce(es.actual_start_at,es.scheduled_start_at)+interval '6 hours')
          >=coalesce(h.actual_start_at,h.scheduled_start_at)-interval '30 minutes'
        AND coalesce(es.actual_start_at,es.scheduled_start_at)<=coalesce(h.actual_end_at,coalesce(h.actual_start_at,h.scheduled_start_at)+interval '6 hours')+interval '30 minutes'
        AND (e.id=ANY($2::uuid[]) OR pn.external_streamer_id IS NOT NULL OR public.reverse_collaborator_mentions(es.title,h.aliases)
          OR public.reverse_collaborator_mentions(es.description,h.aliases))
      ORDER BY es.last_polled_at DESC,es.id LIMIT 11
    ), requested AS (
      SELECT jsonb_build_object('id',e.id,'name',left(coalesce(e.display_name,e.raw_name),64),
        'youtube',CASE WHEN e.platform='youtube' THEN left(e.platform_channel_id,64) WHEN e.secondary_platform='youtube' THEN left(e.secondary_channel_id,64) END,
        'peer',coalesce(pn.evidence,'[]'::jsonb)) AS item
      FROM public.external_streamer e LEFT JOIN peer_names pn ON pn.external_streamer_id=e.id
      WHERE e.review_status='approved' AND (e.id=ANY($2::uuid[]) OR pn.external_streamer_id IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM public.stream_collaborator rejected WHERE rejected.stream_id=$1::uuid
          AND rejected.external_streamer_id=e.id AND rejected.review_status='rejected')
      ORDER BY (e.id=ANY($2::uuid[])) DESC,e.id LIMIT 2
    ), payload AS (
      SELECT jsonb_build_object('host',jsonb_build_object('id',h.id,'videoId',left(h.platform_video_id,64),'title',left(h.title,256),
        'revision',md5(jsonb_build_array(h.title,h.description,h.thumbnail_url,h.status,h.scheduled_start_at,h.actual_start_at,h.actual_end_at)::text),
        'aliases',(SELECT coalesce(jsonb_agg(a),'[]') FROM (SELECT a FROM unnest(h.aliases) a WHERE length(a) BETWEEN 2 AND 40 LIMIT 8) v),
        'start',coalesce(h.actual_start_at,h.scheduled_start_at),'end',h.actual_end_at,'status',h.status,
        'startKind',CASE WHEN h.actual_start_at IS NOT NULL THEN 'actual' ELSE 'scheduled' END,'observedAt',h.updated_at),
        'candidates',coalesce((SELECT jsonb_agg(item) FROM recent),'[]'::jsonb),
        'suspects',coalesce((SELECT jsonb_agg(item) FROM requested),'[]'::jsonb),
        'truncated',(SELECT count(*)>=11 FROM recent) OR (SELECT count(*)>=7 FROM peers),'observedAt',now()) AS value FROM host h
    ) SELECT CASE WHEN octet_length(value::text)<=24000 THEN value
      ELSE jsonb_set(jsonb_set(value,'{candidates}','[]'),'{truncated}','true') END AS value FROM payload;`;
const operations=['capabilities','scope','read','lookup_identities','find_collaborators','classification','mutate','create_event','upsert_twitch'];
const safe=(cause?:unknown)=>new Error('review_outcome_unknown; verify state before any future attempt',cause?{cause:new Error(typeof (cause as {code?:unknown}).code==='string'&&/^[A-Z0-9_]{1,40}$/.test((cause as {code:string}).code)?(cause as {code:string}).code:'review_guard')}:undefined);
type Query=(text:string,args?:unknown[])=>Promise<postgres.RowList<postgres.Row[]>>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const quote=(name:string)=>'"'+name+'"';
const literal=(value:string)=>"'"+value.replaceAll("'","''")+"'";
const arrayText=(values:string[])=>'{'+values.map(value=>'"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"')+'"').join(',')+'}';
const hostRevision=(name='t')=>`md5(jsonb_build_array(${name}.title,${name}.description,${name}.thumbnail_url,${name}.status,${name}.scheduled_start_at,${name}.actual_start_at,${name}.actual_end_at)::text)`;
const timestamp=(value:string)=>`to_char(${value} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
function columnType(table:string,column:string):string {
  if((table==='stream'&&column==='host_revision')||(table==='stream_classification'&&column==='row_revision'))return 'text';
  const type=CURSOR_READ_TABLES[table]?.columns[column];if(!type)throw safe();return type;
}
function projection(table:string,column:string):string {
  if(table==='stream'&&column==='host_revision')return hostRevision();
  if(table==='stream_classification'&&column==='row_revision')return 'md5(row_to_json(t)::text)';
  const type=columnType(table,column),value='t.'+quote(column);
  return type==='timestamp with time zone'?timestamp(value):type.endsWith('[]')?'to_json('+value+')::text':type==='boolean'||['integer','smallint'].includes(type)?value:value+'::text';
}
function scalar(value:unknown,type:string):unknown {
  if(value===null)return null;
  if(type==='boolean'){if(typeof value!=='boolean')throw safe();return value;}
  if(['integer','smallint'].includes(type)){if(typeof value!=='number'||!Number.isInteger(value)||value<-(type==='smallint'?32768:2147483648)||value>(type==='smallint'?32767:2147483647))throw safe();return value;}
  if(type==='real'){if(typeof value!=='number'&&typeof value!=='string'||!Number.isFinite(Number(value)))throw safe();return value;}
  if(typeof value!=='string'||value.includes('\0')||/[\uD800-\uDFFF]/u.test(value))throw safe();
  if(type==='uuid'&&!uuid.test(value))throw safe();
  if(type==='timestamp with time zone'&&(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value))))throw safe();
  if(Object.hasOwn(CURSOR_READ_ENUMS,type)&&!CURSOR_READ_ENUMS[type]!.includes(value))throw safe();
  if(type==='jsonb'){JSON.parse(value);return value;}
  if(type.endsWith('[]')){const array:unknown=JSON.parse(value);if(!Array.isArray(array)||array.length>64||array.some(x=>typeof x!=='string'||x.includes('\0')||/[\uD800-\uDFFF]/u.test(x)))throw safe();return arrayText(array);}
  return value;
}
async function read(q:Query,request:Extract<PostgresReviewerRequest,{operation:'read'|'lookup_identities'}>) {
  const input=request.query,table=CURSOR_READ_TABLES[input.table];if(!table||Buffer.byteLength(JSON.stringify(input))>16384||new Set(input.columns).size!==input.columns.length)throw safe();
  const params:unknown[]=[],bind=(value:unknown,type:string)=>{params.push(scalar(value,type));return '$'+params.length+(type==='timestamp with time zone'||type==='jsonb'?'::text':'')+'::'+type;};
  const columns=input.columns.map(column=>[column,columnType(input.table,column)] as const);
  let count=0;
  const predicates=(input.where??[]).map(filter=>{
    if(!Object.hasOwn(table.columns,filter.column))throw safe();
    const type=table.columns[filter.column]!;if(type==='jsonb'||type.endsWith('[]'))throw safe();
    const column='t.'+quote(filter.column);
    if(filter.op==='in'){count+=filter.values.length;return column+' IN('+filter.values.map(v=>bind(v,type)).join(',')+')';}
    count++;if(filter.op!=='eq'&&!['uuid','timestamp with time zone','integer','smallint','real'].includes(type))throw safe();
    const operator=filter.op==='eq'?'IS NOT DISTINCT FROM':({lt:'<',lte:'<=',gt:'>',gte:'>='} as const)[filter.op];
    return column+' '+operator+' '+bind(filter.value,type);
  });
  if(request.operation==='lookup_identities'){
    const identity=request.query,allowed=POSTGRES_IDENTITY_FIELDS[identity.table];
    if(new Set(identity.fields).size!==identity.fields.length||identity.fields.some(f=>!(allowed as readonly string[]).includes(f)))throw safe();
    const terms=identity.terms.map(term=>bind(term,'text')),fold=(value:string)=>identity.case_sensitive?value:'lower('+value+')';
    const match=(value:string)=>'('+terms.map(term=>identity.match==='exact'?fold(value)+'='+fold(term):'strpos('+fold(value)+','+fold(term)+')>0').join(' OR ')+')';
    predicates.push('('+identity.fields.map(field=>field==='aliases'?'EXISTS(SELECT 1 FROM unnest(t.aliases) alias WHERE '+match('alias')+')':match('t.'+quote(field))).join(' OR ')+')');count+=terms.length;
  }
  if(count>80||!predicates.length)throw safe();
  if(input.after)predicates.push('t.'+quote(table.key)+'>'+bind(input.after,'uuid'));
  const limit=input.limit??64,take=bind(limit,'integer'),lookahead=bind(limit+1,'integer');
  const wire='jsonb_build_object('+columns.map(([column])=>literal(column)+','+projection(input.table,column)).join(',')+')';
  const rows=await q(`WITH selected AS MATERIALIZED(SELECT t.${quote(table.key)} key,${wire} wire FROM public.${quote(input.table)} t WHERE ${predicates.join(' AND ')} ORDER BY t.${quote(table.key)} LIMIT ${lookahead}),
    page AS MATERIALIZED(SELECT * FROM selected ORDER BY key LIMIT ${take}), budget AS(SELECT coalesce(sum(octet_length(wire::text)),0)+count(*)+2 size FROM page)
    SELECT (SELECT size>49152 FROM budget) oversized,CASE WHEN (SELECT size FROM budget)<=49152 THEN coalesce((SELECT jsonb_agg(wire ORDER BY key) FROM page),'[]'::jsonb) END rows,
      CASE WHEN (SELECT count(*) FROM selected)>${take} THEN (SELECT max(key::text) FROM page) END next`,params);
  const result=rows[0];if(rows.length!==1||result?.oversized!==false||!Array.isArray(result.rows))throw safe();
  return {rows:result.rows,column_types:Object.fromEntries(columns),next:result.next};
}
async function checkHosts(q:Query,hosts:PostgresHost[],scope:string[]|null){
  if(scope&&hosts.some(host=>!scope.includes(host.stream_id)))throw safe();
  const rows=await q(`SELECT t.id,${hostRevision()} host_revision FROM public.stream t JOIN public.channel c ON c.id=t.channel_id
    WHERE t.id=ANY($1::uuid[]) AND NOT t.is_hidden AND t.status IN('live','scheduled') AND c.is_active AND c.review_status='approved'`,[arrayText(hosts.map(host=>host.stream_id))]);
  if(rows.length!==hosts.length||hosts.some(host=>!rows.some(row=>row.id===host.stream_id&&row.host_revision===host.host_revision)))throw safe();
}
const selectors:Record<string,readonly (readonly string[])[]>={stream_collaborator:[['id'],['stream_id','raw_name']],external_streamer:[['id']],external_stream:[['id'],['platform','platform_video_id']],stream_event_stream:[['stream_id']]};
async function mutate(q:Query,commands:PostgresMutation[],hosts:PostgresHost[]){
  const hostIds=hosts.map(host=>host.stream_id),seen=new Set<string>(),result:Record<string,unknown>[]=[];
  if(Buffer.byteLength(JSON.stringify(commands))>1048576)throw safe();
  const planned=new Set(commands.filter(command=>command.table==='stream_collaborator'&&command.operation==='insert'&&hostIds.includes(String(command.values?.stream_id))).map(command=>command.values?.external_streamer_id).filter(Boolean));
  for(const command of commands){
    const {table,operation}=command,grant=CURSOR_REVIEW_GRANTS[table]!;
    if(!grant[operation]||(operation==='insert'&&(command.key!==undefined||command.expected!==undefined))||(operation==='delete'&&command.values!==undefined))throw safe();
    const values={...command.values},key={...command.key},expected={...command.expected};
    if(operation!=='insert'&&(!Object.keys(expected).length||!selectors[table]!.some(selector=>selector.length===Object.keys(key).length&&selector.every(field=>Object.hasOwn(key,field)))))throw safe();
    if(operation!=='delete'&&(!Object.keys(values).length||Object.keys(values).some(field=>!(grant[operation] as readonly string[]).includes(field))))throw safe();
    if(operation!=='insert'&&Object.keys(values).some(field=>!Object.hasOwn(expected,field)))throw safe();
    if(Object.keys({...key,...expected}).some(field=>!Object.hasOwn(CURSOR_READ_TABLES[table]!.columns,field)))throw safe();
    if(operation==='delete'&&table!=='stream_event_stream'||table==='stream_event_stream'&&operation!=='insert'&&!['event_id','added_reason','added_at'].every(field=>Object.hasOwn(expected,field)))throw safe();
    if(operation==='update'&&['id','created_at'].some(field=>Object.hasOwn(values,field)))throw safe();
    const params:unknown[]=[],bind=(field:string,value:unknown)=>{const type=columnType(table,field);params.push(scalar(value,type));return '$'+params.length+(type==='timestamp with time zone'||type==='jsonb'?'::text':'')+'::'+type;};
    const condition=(fields:Record<string,unknown>)=>Object.entries(fields).map(([field,value])=>quote(field)+' IS NOT DISTINCT FROM '+bind(field,value)).join(' AND ');
    const keyCondition=operation==='insert'?'':condition(key),oldCondition=operation==='insert'?'':condition(expected);
    const authorityFields=table==='stream_collaborator'?['id','stream_id','matched_channel_id','external_streamer_id']:table==='external_stream'?['id','detected_via_stream_id','external_streamer_id','platform']:table==='external_streamer'?['id','first_seen_stream_id']:['stream_id'];
    const assignments=operation==='update'?Object.entries(values).map(([field,value])=>({field,bound:bind(field,value)})):[];
    const effective=assignments.length?',('+assignments.map(({field,bound})=>quote(field)+' IS DISTINCT FROM '+bound).join(' OR ')+') effective_change':'';
    const old=operation==='insert'?null:(await q('SELECT '+authorityFields.map(quote).join(',')+effective+' FROM public.'+quote(table)+' WHERE '+keyCondition+' AND '+oldCondition+' FOR UPDATE NOWAIT',params))[0];
    if(operation!=='insert'&&!old)throw safe();
    const target=table==='stream_event_stream'?'stream_id':'id',identity=old?.[target]??values[target]??(operation==='insert'&&table!=='stream_collaborator'?crypto.randomUUID():null);
    if(identity!==null){const unique=table+':'+identity;if(seen.has(unique))throw safe();seen.add(unique);}
    if(table==='stream_collaborator'){
      const stream=values.stream_id??old?.stream_id;if(typeof stream!=='string'||!hostIds.includes(stream))throw safe();
      const roster=Object.hasOwn(values,'matched_channel_id')?values.matched_channel_id:old?.matched_channel_id;
      const external=Object.hasOwn(values,'external_streamer_id')?values.external_streamer_id:old?.external_streamer_id;
      if(roster&&external||operation==='insert'&&!roster&&!external)throw safe();
      if(roster){const rows=await q('SELECT 1 FROM public.channel c JOIN public.stream h ON h.id=$1::uuid WHERE c.id=$2::uuid AND c.id<>h.channel_id AND c.is_active AND c.review_status=\'approved\'',[stream,roster]);if(rows.length!==1)throw safe();}
      if(external){const rows=await q("SELECT 1 FROM public.external_streamer WHERE id=$1::uuid AND review_status='approved'",[external]);if(rows.length!==1)throw safe();}
      if(operation==='insert'){
        if(values.confidence!==1||values.review_status!=='approved')throw safe();values.source='manual:grok-review';
        await q("SELECT pg_advisory_xact_lock(hashtextextended('review-collab:'||$1::text,0))",[stream]);
        const duplicates=await q('SELECT 1 FROM public.stream_collaborator WHERE stream_id=$1::uuid AND (matched_channel_id=$2::uuid OR external_streamer_id=$3::uuid) AND (external_streamer_id IS NOT NULL OR review_status<>\'rejected\') LIMIT 1',[stream,roster??null,external??null]);if(duplicates.length)throw safe();
      }
    }else if(table==='external_streamer'){
      if(operation==='insert'){
        if(!hostIds.includes(String(values.first_seen_stream_id))||!values.id)throw safe();
      }else {
        const related=await q('SELECT 1 WHERE $1::uuid=ANY($2::uuid[]) OR EXISTS(SELECT 1 FROM public.stream_collaborator WHERE external_streamer_id=$3::uuid AND stream_id=ANY($2::uuid[])) OR EXISTS(SELECT 1 FROM public.external_stream WHERE external_streamer_id=$3::uuid AND detected_via_stream_id=ANY($2::uuid[]))',[old?.first_seen_stream_id??null,arrayText(hostIds),identity]);
        if(!related.length&&!planned.has(identity))throw safe();
      }
    }else if(table==='external_stream'){
      if(old&&!hostIds.includes(String(old.detected_via_stream_id)))throw safe();
      const stream=values.detected_via_stream_id??old?.detected_via_stream_id,external=values.external_streamer_id??old?.external_streamer_id;
      if(!hostIds.includes(String(stream)))throw safe();
      const related=await q("SELECT 1 FROM public.external_streamer e WHERE e.id=$1::uuid AND e.review_status='approved' AND EXISTS(SELECT 1 FROM public.stream_collaborator WHERE stream_id=$2::uuid AND external_streamer_id=e.id)",[external,stream]);if(related.length!==1)throw safe();
    }else if(table==='stream_event_stream'){
      if(!hostIds.includes(String(key.stream_id??values.stream_id))||values.stream_id!==undefined&&!hostIds.includes(String(values.stream_id)))throw safe();
      if(operation!=='delete'&&values.added_reason!=='manual:grok-review')throw safe();
    }
    if(operation==='update'&&old?.effective_change===false)continue;
    let statement:string;
    if(operation==='insert'){
      const fields=Object.keys(values);statement='INSERT INTO public.'+quote(table)+'('+fields.map(quote).join(',')+') VALUES('+fields.map(field=>bind(field,values[field])).join(',')+')';
    }else if(operation==='update')statement='UPDATE public.'+quote(table)+' SET '+assignments.map(({field,bound})=>quote(field)+'='+bound).join(',')+' WHERE '+keyCondition+' AND '+oldCondition;
    else statement='DELETE FROM public.'+quote(table)+' WHERE '+keyCondition+' AND '+oldCondition;
    const changed=await q(statement+' RETURNING '+quote(target),params);if(changed.length!==1)throw safe();result.push(changed[0]!);
  }
  return {status:result.length?'applied':'unchanged',changed:result.length,rows:result};
}
async function classification(q:Query,request:Extract<PostgresReviewerRequest,{operation:'classification'}>){
  const row=(await q(`WITH locked AS MATERIALIZED(
    SELECT stream_type,game_canonical,resolved_topic_slug,md5(row_to_json(sc)::text) row_revision
    FROM public.stream_classification sc WHERE stream_id=$1::uuid FOR UPDATE NOWAIT
  ),payload AS(SELECT to_jsonb(locked) value FROM locked)
    SELECT octet_length(value::text)>49152 oversized,
      CASE WHEN octet_length(value::text)<=49152 THEN value END value FROM payload`,[request.stream_id]))[0];
  if(row?.oversized===true)throw safe();
  const current=row?.value as Record<string,unknown>|undefined;
  if(!current||current.row_revision!==request.expected_revision)return {status:'stale',changed:0};
  const fields=['stream_type','game_canonical','resolved_topic_slug'] as const;
  const previous=Object.fromEntries(fields.filter(field=>current[field]!==request.value[field]).map(field=>[field,current[field]]));
  if(!Object.keys(previous).length)return {status:'unchanged',changed:0};
  const {stream_type,game_canonical,resolved_topic_slug}=request.value;
  const mapping=await q('SELECT 1 FROM public.stream_classification WHERE stream_type=$1::text AND game_canonical IS NOT DISTINCT FROM $2::text AND resolved_topic_slug IS NOT DISTINCT FROM $3::text LIMIT 1',[stream_type,game_canonical,resolved_topic_slug]);
  if(!mapping.length)return {status:'unknown_mapping',changed:0};
  const rows=await q(`WITH signed AS(SELECT jsonb_build_object('by','grok-second-pass','at',${timestamp('clock_timestamp()')},'reason',$2::text,'previous',$3::text::jsonb) value),
    audit AS(SELECT sc.raw_json||jsonb_build_object('manual_override',signed.value,'manual_override_history',coalesce(sc.raw_json->'manual_override_history','[]'::jsonb)
      ||CASE WHEN sc.raw_json ? 'manual_override' AND (sc.raw_json->'manual_override_history'->-1) IS DISTINCT FROM (sc.raw_json->'manual_override') THEN jsonb_build_array(sc.raw_json->'manual_override') ELSE '[]'::jsonb END
      ||jsonb_build_array(signed.value)) value FROM public.stream_classification sc CROSS JOIN signed
      WHERE sc.stream_id=$1::uuid AND jsonb_typeof(sc.raw_json)='object' AND (NOT sc.raw_json ? 'manual_override_history' OR jsonb_typeof(sc.raw_json->'manual_override_history')='array'))
    UPDATE public.stream_classification sc SET stream_type=$4::text,game_canonical=$5::text,resolved_topic_slug=$6::text,raw_json=audit.value
    FROM audit WHERE sc.stream_id=$1::uuid AND octet_length(audit.value::text)<=16384 RETURNING sc.stream_id`,[request.stream_id,request.reason,JSON.stringify(previous),stream_type,game_canonical,resolved_topic_slug]);
  return rows.length===1?{status:'applied',changed:1}:{status:'audit_limit',changed:0};
}

function createStore(url:string,role:Role,options:PostgresReviewerOptions):PostgresReviewerAuthorizedStore {
  let parsed:URL,username:string;
  try {parsed=new URL(url);username=decodeURIComponent(parsed.username);}catch {throw new Error('Invalid restricted reviewer connection');}
  if(!['postgres:','postgresql:'].includes(parsed.protocol)||!parsed.hostname||!parsed.password||parsed.pathname.length<2||parsed.search||parsed.hash||
    ![role,role+'.projectrefplaceholdr'].includes(username)||process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw new Error('Invalid restricted reviewer connection');
  const mode=options.mode??'report-only',ready=options.ready??mode==='write';
  if(!['write','report-only'].includes(mode)||typeof ready!=='boolean'||(options.tlsCa!==undefined&&(typeof options.tlsCa!=='string'||options.tlsCa.length>32768||!options.tlsCa.includes('BEGIN CERTIFICATE')||options.tlsCa.includes('PRIVATE KEY'))))throw new Error('Invalid reviewer configuration');
  const sql=postgres(url,{max:1,prepare:false,max_pipeline:0,idle_timeout:0,connect_timeout:3,fetch_types:false,
    ssl:{rejectUnauthorized:true,...(options.tlsCa?{ca:options.tlsCa}:{})},connection:{application_name:'chatgpt-'+role}});
  let closing=false;
  const transaction=async<T>(work:(q:(text:string,args?:unknown[])=>Promise<postgres.RowList<postgres.Row[]>>)=>Promise<T>)=>{
    const deadline=performance.now()+5000;
    return sql.begin(async tx=>{
      await tx.unsafe("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='1s';SET LOCAL idle_in_transaction_session_timeout='5s';SET LOCAL transaction_timeout='5s'");
      const q=async(statement:string,args:unknown[]=[])=>{
        const remaining=Math.floor(deadline-performance.now());if(remaining<1)throw safe();
        // PostgreSQL 17 transaction_timeout is the absolute deadline across
        // all statements; rejection is awaited through rollback, never orphaned.
        return await tx.unsafe(statement,args as never[]);
      };
      const proof=await q('SELECT current_user AS role,session_user AS login');
      if(proof.length!==1||proof[0]!.role!==role||proof[0]!.login!==role)throw safe();
      const result=await work(q);if(performance.now()>=deadline)throw safe();return result;
    });
  };
  const freshSession=(session:McpOAuthSession)=>{
    const now=Math.floor(Date.now()/1000);
    if(!session||!uuid.test(session.subject)||!uuid.test(session.clientId)||!uuid.test(session.sessionId)||typeof session.audience!=='string'||session.audience.length>2048||
      !Number.isSafeInteger(session.issuedAt)||session.issuedAt<1||session.issuedAt>now+60||!Number.isSafeInteger(session.expiresAt)||session.expiresAt<=now||
      session.expiresAt<=session.issuedAt||session.expiresAt-session.issuedAt>3600)throw safe();
    try{const resource=new URL(session.audience);if(resource.protocol!=='https:'||resource.username||resource.password||resource.search||resource.hash)throw safe();}catch{throw safe();}
  };
  const authorize=async(q:Query,session:McpOAuthSession)=>{
    freshSession(session);
    const rows=await q('SELECT review_mcp_auth.assert_authorized($1::uuid,$2::uuid,$3::text,$4::uuid) AS value',[session.subject,session.clientId,session.audience,session.sessionId]);
    if(rows.length!==1||typeof rows[0]?.value!=='string'||!/^[0-9a-f]{32}$/.test(rows[0].value))throw safe();
  };
  const execute=async(input:unknown,serializeResponse:PostgresResponseSerializer,session?:McpOAuthSession):Promise<{result:unknown;wire:string}>=>{
    if(closing)throw safe();
    if(typeof serializeResponse!=='function')throw safe();
    if(session)freshSession(session);
    const request=(role==='cursor_batch_reviewer'?postgresCursorRequest:postgresScheduledRequest).parse(input) as PostgresReviewerRequest;
    const run=request.operation==='capabilities'||request.operation==='claim_ready'?null:'owner_id'in request?request.owner_id:'run_id'in request?request.run_id:null;
    try { await transaction(async q=>{const rows=await q('SELECT review_cloud.admit($1::uuid,$2::text) AS value',[run,request.operation]);if(rows[0]?.value!==true)throw safe();});
    let reverseReservation:string|undefined;
    if(request.operation==='find_collaborators') reverseReservation=await transaction(async q=>{if(session)await authorize(q,session);const rows=await q('SELECT public.reserve_cursor_reverse_evidence($1::uuid,$2::uuid,$3::uuid) value',[request.stream_id,'batch_id'in request?request.batch_id:null,'owner_id'in request?request.owner_id:null]);if(!['admitted','out_of_scope','lookup_budget_denied'].includes(String(rows[0]?.value)))throw safe();if(session)freshSession(session);return rows[0]!.value as string;});
    return await transaction(async q=>{
      if(session)await authorize(q,session);
      let result:unknown,chargedRun=run;
      const owner=async():Promise<string[]|null>=>{
        if('batch_id'in request&&request.operation!=='finish'){await q("SELECT set_config('tsukimi.cursor_batch_id',$1::text,true),set_config('tsukimi.cursor_owner_id',$2::text,true)",[request.batch_id,request.owner_id]);const ids=await q('SELECT to_jsonb(cursor_review.assert_owner()) AS ids');if(!Array.isArray(ids[0]?.ids))throw safe();return ids[0]!.ids as string[];}
        return null;
      };
      const scope=await owner();
      const product=['classification','mutate','create_event','upsert_twitch'].includes(request.operation);
      if(product&&mode==='report-only')throw new CursorReportOnly();
      const hosts='hosts'in request?request.hosts:request.operation==='classification'?[{stream_id:request.stream_id,host_revision:request.host_revision}]:null;
      if(hosts)await checkHosts(q,hosts,scope);
      if(request.operation==='capabilities')result={role,storage:'postgres',mode,ready,evidence_reads:true,operations:role==='cursor_batch_reviewer'?[...operations,'claim_ready','finish']:operations,max_scope_streams:role==='cursor_batch_reviewer'?64:4096,max_mutations:48,max_event_members:64,max_twitch_evidence_bytes:8192};
      else if(request.operation==='claim_ready'){
        const rows=await q('SELECT cursor_review.claim_ready($1::uuid) AS value',[request.owner_id]);result=rows[0]?.value;
        const value=result as {status?:string};if(value?.status==='claimed'){const registered=await q('SELECT review_cloud.register_batch($1::uuid) AS value',[request.owner_id]);if(registered[0]?.value!==true)throw safe();chargedRun=request.owner_id;}else if(value?.status!=='unavailable')throw safe();
      }
      else if(request.operation==='scope'){
        if('batch_id'in request){const rows=await q(`SELECT to_jsonb(cursor_review.assert_owner()) stream_ids,${timestamp('clock_timestamp()')} observed_at`);result=rows[0];}
        else {const rows=await q(`WITH scope AS MATERIALIZED(SELECT id FROM public.stream WHERE NOT is_hidden AND status IN('live','scheduled') ORDER BY id LIMIT 4097) SELECT CASE WHEN count(*)<=4096 THEN coalesce(jsonb_agg(id ORDER BY id),'[]'::jsonb) END stream_ids,${timestamp('clock_timestamp()')} observed_at FROM scope`);if(!Array.isArray(rows[0]?.stream_ids))throw safe();const deadline=await q(`SELECT ${timestamp('review_cloud.run_deadline($1::uuid)')} run_expires_at`,[request.run_id]);result={...rows[0],run_expires_at:deadline[0]?.run_expires_at};}
      }
      else if(request.operation==='read'||request.operation==='lookup_identities')result=await read(q,request);
      else if(request.operation==='mutate')result=await mutate(q,request.mutations,request.hosts);
      else if(request.operation==='classification')result=await classification(q,request);
      else if(request.operation==='create_event'){
        if(request.members.some(member=>!request.hosts.some(host=>host.stream_id===member.stream_id))||request.event.event_tag&&!/T[1-9][0-9]*$/.test(request.event.event_tag)||Buffer.byteLength(JSON.stringify(request.event))+Buffer.byteLength(JSON.stringify(request.members))>65536)throw safe();
        const rows=await q('SELECT public.review_create_stream_event($1::text::jsonb,$2::text::jsonb) value',[JSON.stringify(request.event),JSON.stringify(request.members)]);result=rows[0]?.value;
        const receipt=result as {status?:string;changed?:number;event_id?:string};if(receipt?.status==='applied'){if(receipt.changed!==request.members.length||receipt.event_id!==request.event.id)throw safe();}else if(!['busy','stale','conflict','out_of_scope'].includes(String(receipt?.status))||receipt.changed!==0)throw safe();
      }
      else if(request.operation==='upsert_twitch'){
        if(!request.hosts.some(host=>host.stream_id===request.evidence.host_id)||Buffer.byteLength(JSON.stringify(request.evidence))>8192)throw safe();
        const rows=await q(twitchLiveUpsertSql,[request.evidence]);if(rows.length>1)throw safe();result=rows.length?{status:'applied',changed:1,rows}:{status:'deferred',changed:0,rows:[]};
      }
      else if(request.operation==='find_collaborators'){
        if(reverseReservation!=='admitted')result={status:reverseReservation,candidates:[],complete:false};
        else {const discovery=createDiscoveryService({reserve:async kind=>kind==='lookup',identities:async()=>[],read:async()=>{const rows=await q(reverseCacheSql,[request.stream_id,arrayText(request.suspects??[])]);if(rows.length>1)throw safe();return (rows[0]?.value??null) as Bundle|null;}});result=await discovery({stream_id:request.stream_id,mode:'cached',suspects:request.suspects});if(Buffer.byteLength(JSON.stringify(result))>8192)throw safe();}
      }
      else if(request.operation==='finish') {const rows=await q('SELECT cursor_review.finish_batch($1::uuid,$2::uuid,$3::boolean) value',[request.batch_id,request.owner_id,request.succeeded]);if(typeof rows[0]?.value!=='boolean')throw safe();result={acknowledged:rows[0]!.value};}
      else throw safe();
      const wire=serializeResponse(Object.freeze({protocol:request.protocol,result}));
      if(result===undefined||typeof wire!=='string'||wire.includes('\0')||Buffer.byteLength(wire)>(role==='cursor_batch_reviewer'?65536:262144)||Buffer.from(wire,'utf8').toString('utf8')!==wire)throw safe();
      const encoded:unknown=JSON.parse(wire);if(encoded===null||typeof encoded!=='object'||Array.isArray(encoded))throw safe();
      const rows=await q('SELECT review_cloud.charge($1::uuid,$2::integer) AS value',[chargedRun,Buffer.byteLength(wire)]);
      if(rows[0]?.value!==true)throw safe();if(hosts)await checkHosts(q,hosts,scope);await owner();if(session)freshSession(session);return {result,wire};
    });}catch(error){if(error instanceof CursorReportOnly)throw error;throw safe(error);}
  };
  return {
    close:async()=>{closing=true;await sql.end({timeout:1});},
    call:async input=>(await execute(input,response=>JSON.stringify(response))).result,
    callWire:async(input,serializeResponse)=>(await execute(input,serializeResponse)).wire,
    callWireAuthorized:async(input:unknown,serializeResponse:PostgresResponseSerializer,session:McpOAuthSession)=>{
      freshSession(session);const proof=Object.freeze({...session});return (await execute(input,serializeResponse,proof)).wire;
    },
    controlTransaction:async<T>(work:(query:ReviewerControlQuery)=>Promise<T>):Promise<T>=>{
      if(closing||typeof work!=='function')throw safe();
      try{const completed=await transaction(async query=>({value:await work(query)}));return completed.value;}catch(error){throw safe(error);}
    },
  };
}
export const createPostgresCursorReviewer=(url:string,options:PostgresReviewerOptions={})=>createStore(url,'cursor_batch_reviewer',options);
export const createPostgresScheduledReviewer=(url:string,options:PostgresReviewerOptions={})=>createStore(url,'grok_second_pass',options);
