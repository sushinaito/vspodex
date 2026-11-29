import {reviewReal,reviewRealDecimal,reviewRealPredicate} from './review-real';
import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from './youtube-admission';
import {normalizeReviewTimestamp} from './cursor-event';
import {parseCursorIdentityQuery} from './cursor-identity';
import {CURSOR_READ_ENUMS} from './cursor-read-tables';
import {SCHEDULED_READ_TABLES} from './scheduled-read-tables';
import {d1JsonObjectSql} from './json-object-sql';
export {SCHEDULED_READ_TABLES} from './scheduled-read-tables';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
type Wire=string|number|null;
type Key=Record<string,string|number>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const bytes=(value:string)=>new TextEncoder().encode(value).byteLength;
const quote=(value:string)=>'"'+value+'"';
const plain=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&[null,Object.prototype].includes(Object.getPrototypeOf(value));
function text(value:unknown):string {
  if(typeof value!=='string'||value.includes('\0')||/[\uD800-\uDFFF]/u.test(value))throw new Error('Invalid reviewer text');
  return value;
}
function scalar(value:unknown,type:string):Wire {
  if(type==='jsonb'||type.endsWith('[]'))throw new Error('Structured evidence requires a named lookup');
  if(value===null)return null;
  if(type==='bigint'){
    const v=text(value);if(!/^(?:0|-[1-9][0-9]*|[1-9][0-9]*)$/.test(v)||v.length>20||BigInt(v)<-9223372036854775808n||BigInt(v)>9223372036854775807n)throw new Error('Invalid bigint filter');return v;
  }
  if(['integer','smallint','real','boolean'].includes(type)){
    if(typeof value!=='number'||!Number.isFinite(value))throw new Error('Invalid reviewer number');
    if(type==='real')return reviewReal(value);
    const max=type==='smallint'?32767:type==='boolean'?1:2147483647,min=type==='boolean'?0:-max-1;
    if(!Number.isInteger(value)||value<min||value>max)throw new Error('Invalid integer filter');return value;
  }
  const v=text(value);
  if(type==='uuid'){if(!uuid.test(v.toLowerCase()))throw new Error('Invalid reviewer UUID');return v.toLowerCase();}
  if(type==='timestamp with time zone')return normalizeReviewTimestamp(v);
  if(type==='date'){
    const date=new Date(v+'T00:00:00Z');if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||v.startsWith('0000')||!Number.isFinite(date.valueOf())||date.toISOString().slice(0,10)!==v)throw new Error('Invalid date filter');return v;
  }
  if(Object.hasOwn(CURSOR_READ_ENUMS,type)&&!CURSOR_READ_ENUMS[type]!.includes(v))throw new Error('Invalid reviewer enum');
  return v;
}
function cursor(input:unknown,table:typeof SCHEDULED_READ_TABLES[string]):Key {
  if(!plain(input)||Object.keys(input).length!==table.keys.length||table.keys.some(k=>!Object.hasOwn(input,k)||input[k]===null))throw new Error('Invalid reviewer cursor');
  const output=Object.fromEntries(table.keys.map(k=>[k,scalar(input[k],table.columns[k]!)])) as Key;
  if(bytes(JSON.stringify(output))>8192)throw new Error('Reviewer cursor exceeds8KiB');return output;
}
function validValue(value:unknown,type:string):boolean {
  if(value===null)return true;
  try{
    if(type==='jsonb'||type.endsWith('[]')){const parsed:unknown=JSON.parse(text(value));return type==='jsonb'||Array.isArray(parsed);}
    if(type==='real'){reviewReal(value);return true;}
    return scalar(value,type)===value;
  }catch{return false;}
}
export interface ScheduledReadPage {rows:Record<string,Wire>[];column_types:Record<string,string>;next:Key|null}

/** Fixed saved source role, with no caller-selected role or raw SQL. Projected
 * pages use complete primary-key cursors (text keys explicitly use binary/C
 * ordering); bigint/JSON text and microsecond timestamps remain lossless.
 * This factory installs no route, credential, schedule or production runtime.
 */
export function createD1ScheduledReader(binding:Binding) {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw new Error('Native scheduled read binding required');
  const receipt=async(sql:string,params:Wire[],limit:number,signal?:AbortSignal):Promise<Record<string,unknown>>=>{
    signal?.throwIfAborted();
    const out=await withD1YouTubeCommit(3000,()=>binding.batch([binding.prepare(sql).bind(...params)]),signal);
    if(!Array.isArray(out)||out.length!==1||bytes(JSON.stringify(out))>limit)throw new Error('Unknown scheduled read receipt');
    const item=out[0];if(!item||item.success!==true||item.meta?.changes!==0||!Array.isArray(item.results)||item.results.length!==1||!plain(item.results[0]))throw new Error('Invalid scheduled read receipt');return item.results[0];
  };
  const execute=async(input:unknown,signal?:AbortSignal,identity?:ReturnType<typeof parseCursorIdentityQuery>):Promise<ScheduledReadPage>=>{
    if(!plain(input)||Object.keys(input).some(k=>!['table','columns','where','limit','after'].includes(k))||typeof input.table!=='string'||!Object.hasOwn(SCHEDULED_READ_TABLES,input.table))throw new Error('Invalid scheduled read table or shape');
    if(bytes(JSON.stringify(input))>16384)throw new Error('Reviewer read input exceeds16KiB');
    const table=SCHEDULED_READ_TABLES[input.table]!;
    if(!Array.isArray(input.columns)||input.columns.length<1||input.columns.length>32||new Set(input.columns).size!==input.columns.length||input.columns.some(c=>typeof c!=='string'||!Object.hasOwn(table.columns,c)))throw new Error('Invalid reviewer projection');
    const columns=[...input.columns] as string[],limit=input.limit??64;
    if(!Array.isArray(input.where)||input.where.length<(identity?0:1)||input.where.length>8)throw new Error('Reviewer read requires1..8predicates');
    if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>64)throw new Error('Reviewer page requires1..64rows');
    const after=input.after===null||input.after===undefined?null:cursor(input.after,table);
    const params:Wire[]=[],bind=(v:Wire)=>{params.push(v);return '?'+params.length;};
    const value=(v:unknown,type:string)=>{const slot=bind(scalar(v,type));return type==='bigint'?'CAST('+slot+' AS INTEGER)':slot;};
    const column=(k:string)=>'t.'+quote(k)+(table.columns[k]==='text'?' COLLATE BINARY':'');
    const project=(k:string)=>table.columns[k]==='bigint'?'CAST(t.'+quote(k)+' AS TEXT)':'t.'+quote(k);
    let filterValues=0;
    const predicates=input.where.map(filter=>{
      if(!plain(filter)||typeof filter.column!=='string'||!Object.hasOwn(table.columns,filter.column)||!['eq','in','lt','lte','gt','gte'].includes(filter.op as string))throw new Error('Invalid reviewer predicate');
      const op=filter.op as string,type=table.columns[filter.column]!,fields=op==='in'?['column','op','values']:['column','op','value'];
      if(Object.keys(filter).length!==3||Object.keys(filter).some(k=>!fields.includes(k)))throw new Error('Invalid reviewer predicate fields');
      if(op==='in'){
        if(!Array.isArray(filter.values)||!filter.values.length||filter.values.length>64)throw new Error('Invalid reviewer IN bound');
        filterValues+=filter.values.length;
        if(type==='real')return reviewRealPredicate(column(filter.column),'in',filter.values,bind);
        return column(filter.column)+' IN('+filter.values.map(v=>value(v,type)).join(',')+')';
      }
      if(op!=='eq'&&!['text','uuid','date','timestamp with time zone','integer','smallint','bigint','real'].includes(type))throw new Error('Range requires an ordered scalar');
      filterValues++;
      if(type==='real')return reviewRealPredicate(column(filter.column),op as 'eq'|'lt'|'lte'|'gt'|'gte',[filter.value],bind);
      return column(filter.column)+' '+(op==='eq'?'IS':({lt:'<',lte:'<=',gt:'>',gte:'>='} as Record<string,string>)[op])+' '+value(filter.value,type);
    });
    const beforeIdentity=params.length;
    if(identity)predicates.push(identity.predicate(bind));
    filterValues+=params.length-beforeIdentity;
    if(filterValues>80)throw new Error('Reviewer filters exceed80values');
    const profile=identity?.profile?bind(identity.profile):null;
    const profileCheck=profile?'EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id='+profile+')':'1';
    if(after)predicates.push('('+table.keys.map(column).join(',')+')>('+table.keys.map(k=>value(after[k],table.columns[k]!)).join(',')+')');
    const take=bind(limit),lookahead=bind(limit+1),keyNames=table.keys.map((_,i)=>quote('_k'+i));
    const ordered=(desc=false)=>keyNames.map((k,i)=>k+(table.columns[table.keys[i]!]==='text'?' COLLATE BINARY':'')+(desc?' DESC':'')).join(',');
    const sql=`WITH authority AS MATERIALIZED(SELECT ${profileCheck} profile_verified),
      selected AS MATERIALIZED(SELECT ${table.keys.map((k,i)=>'t.'+quote(k)+' AS '+keyNames[i]).join(',')},
        ${d1JsonObjectSql(table.keys.map(k=>[k,project(k)] as const))} keywire,
        ${d1JsonObjectSql(columns.map(k=>[k,project(k)] as const))} wire
        FROM ${quote('public__'+input.table)} t CROSS JOIN authority WHERE authority.profile_verified=1 AND ${predicates.join(' AND ')} ORDER BY ${table.keys.map(column).join(',')} LIMIT ${lookahead}),
      page AS MATERIALIZED(SELECT * FROM selected ORDER BY ${ordered()} LIMIT ${take}),
      continuation AS(SELECT CASE WHEN (SELECT count(*) FROM selected)>${take} THEN (SELECT keywire FROM page ORDER BY ${ordered(true)} LIMIT 1) END next),
      budget AS(SELECT coalesce(sum(length(CAST(wire AS BLOB))),0)+count(*)+2>49152 OR coalesce((SELECT length(CAST(next AS BLOB))>8192 FROM continuation),0) oversized FROM page)
      SELECT (SELECT profile_verified FROM authority) profile_verified,(SELECT oversized FROM budget) oversized,
        CASE WHEN (SELECT oversized FROM budget)=0 THEN coalesce((SELECT json_group_array(json(wire)) FROM page),'[]') END wire,
        CASE WHEN (SELECT oversized FROM budget)=0 THEN (SELECT next FROM continuation) END next`;
    const row=await receipt(sql,params,131072,signal);
    if(Object.keys(row).sort().join(',')!=='next,oversized,profile_verified,wire'||row.profile_verified!==1)throw new Error('Unverified scheduled identity text profile');
    if(row.oversized===1&&row.wire===null&&row.next===null)throw new Error('Reviewer page or cursor too large; narrow projection or page size');
    if(row.oversized!==0||typeof row.wire!=='string'||bytes(row.wire)>49152||(row.next!==null&&typeof row.next!=='string'))throw new Error('Invalid scheduled page receipt');
    const rows:unknown=JSON.parse(row.wire),keys=[...columns].sort().join(',');
    if(!Array.isArray(rows)||rows.length>limit||rows.some(v=>!plain(v)||Object.keys(v).sort().join(',')!==keys||columns.some(k=>!validValue(v[k],table.columns[k]!))))throw new Error('Invalid scheduled row receipt');
    for(const value of rows)for(const k of columns)if(value[k]!==null&&table.columns[k]==='real')value[k]=reviewRealDecimal(value[k]);
    const next=row.next===null?null:cursor(JSON.parse(row.next as string),table);
    if(next&&rows.length!==limit)throw new Error('Invalid scheduled continuation');
    return {rows:rows as Record<string,Wire>[],column_types:Object.fromEntries(columns.map(k=>[k,table.columns[k]!])),next};
  };
  return {
    read:(input:unknown,signal?:AbortSignal)=>execute(input,signal),
    lookupIdentities:async(input:unknown,signal?:AbortSignal)=>{const identity=parseCursorIdentityQuery(input);return execute(identity.query,signal,identity);},
    async scope(signal?:AbortSignal):Promise<{stream_ids:string[];observed_at:string}> {
      const row=await receipt(`WITH selected AS MATERIALIZED(SELECT id FROM public__stream WHERE is_hidden=0 AND status IN('live','scheduled') ORDER BY id LIMIT 4097)
        SELECT ${clock} observed_at,(SELECT count(*)>4096 FROM selected) oversized,
          CASE WHEN (SELECT count(*) FROM selected)<=4096 THEN coalesce((SELECT json_group_array(id) FROM selected),'[]') END wire`,[],262144,signal);
      if(Object.keys(row).sort().join(',')!=='observed_at,oversized,wire')throw new Error('Invalid scheduled scope receipt');
      if(row.oversized===1&&row.wire===null)throw new Error('Scheduled scope exceeds4096capacity; review is incomplete');
      if(row.oversized!==0||typeof row.wire!=='string'||bytes(row.wire)>163842||typeof row.observed_at!=='string'||normalizeReviewTimestamp(row.observed_at)!==row.observed_at)throw new Error('Invalid scheduled scope receipt');
      const ids:unknown=JSON.parse(row.wire);
      if(!Array.isArray(ids)||ids.length>4096||ids.some((id,i)=>typeof id!=='string'||!uuid.test(id)||(i>0&&ids[i-1]>=id)))throw new Error('Invalid scheduled scope IDs');
      return {stream_ids:ids as string[],observed_at:row.observed_at};
    },
  };
}
