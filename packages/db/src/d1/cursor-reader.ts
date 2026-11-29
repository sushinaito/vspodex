import {reviewReal,reviewRealDecimal,reviewRealPredicate} from './review-real';
import {parseCursorIdentityQuery} from './cursor-identity';
import type {AnyD1Database} from 'drizzle-orm/d1';
import {withD1YouTubeCommit} from './youtube-admission';
import {normalizeReviewTimestamp} from './cursor-event';
import {CURSOR_READ_TABLES,CURSOR_READ_ENUMS} from './cursor-read-tables';
import {d1JsonObjectSql} from './json-object-sql';
export {CURSOR_READ_TABLES,CURSOR_READ_ENUMS} from './cursor-read-tables';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
type Wire=string|number|null;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clock="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const bytes=(value:string)=>new TextEncoder().encode(value).byteLength;
const plain=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&[null,Object.prototype].includes(Object.getPrototypeOf(value));
const quote=(value:string)=>'"'+value+'"';
function identity(value:unknown):string {
  if(typeof value!=='string'||!uuid.test(value))throw new Error('Invalid reviewer UUID');
  return value.toLowerCase();
}
function scalar(value:unknown,type:string):Wire {
  if(type==='jsonb'||type.endsWith('[]'))throw new Error('Structured evidence filters require a named lookup');
  if(value===null)return null;
  if(Object.hasOwn(CURSOR_READ_ENUMS,type)&&(typeof value!=='string'||!CURSOR_READ_ENUMS[type]!.includes(value)))throw new Error('Invalid reviewer enum filter');
  if(type==='uuid')return identity(value);
  if(type==='timestamp with time zone'){
    if(typeof value!=='string')throw new Error('Invalid timestamp filter');
    return normalizeReviewTimestamp(value);
  }
  if(['integer','smallint','real','boolean'].includes(type)){
    if(typeof value!=='number'||!Number.isFinite(value))throw new Error('Invalid numeric filter');
    if(type==='real'){
      return reviewReal(value);
    }
    const max=type==='smallint'?32767:type==='boolean'?1:2147483647,min=type==='boolean'?0:-max-1;
    if(!Number.isInteger(value)||value<min||value>max)throw new Error('Invalid integer filter');return value;
  }
  if(typeof value!=='string'||value.includes('\0')||/[\uD800-\uDFFF]/u.test(value))throw new Error('Invalid text filter');
  return value;
}
export interface CursorReadPage {rows:Record<string,Wire>[];column_types:Record<string,string>;next:string|null}

/** Nine source-granted public tables only. SQL projects,filters,paginates and
 * gates bytes before egress. Current ownership is checked in this same query;
 * related evidence is readable, but this grants no later write authority.
 * JSON/array text is not decoded through JS numbers, and timestamps retain
 * microseconds. Clients use column_types to interpret the lossless wire values.
 */
export function createD1CursorReader(binding:Binding) {
  if(!binding||typeof binding.prepare!=='function'||typeof binding.batch!=='function')throw new Error('Native Cursor read binding required');
  const execute=async(batch:string,owner:string,input:unknown,signal?:AbortSignal,identityQuery?:ReturnType<typeof parseCursorIdentityQuery>):Promise<CursorReadPage>=>{
    const batchId=identity(batch),ownerId=identity(owner);
    if(!plain(input)||Object.keys(input).some(k=>!['table','columns','where','limit','after'].includes(k))||typeof input.table!=='string'||!Object.hasOwn(CURSOR_READ_TABLES,input.table))throw new Error('Invalid reviewer read table or shape');
    if(bytes(JSON.stringify(input))>16384)throw new Error('Reviewer read input exceeds16KiB');
    const table=CURSOR_READ_TABLES[input.table]!;
    if(!Array.isArray(input.columns)||input.columns.length<1||input.columns.length>32||new Set(input.columns).size!==input.columns.length||input.columns.some(c=>typeof c!=='string'||!Object.hasOwn(table.columns,c)))throw new Error('Invalid reviewer projection');
    const columns=[...input.columns] as string[];
    if(!Array.isArray(input.where)||input.where.length<(identityQuery?0:1)||input.where.length>8)throw new Error('Reviewer read requires1..8predicates');
    const limit=input.limit??64;
    if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>64)throw new Error('Reviewer page requires1..64rows');
    const after=input.after===undefined||input.after===null?null:identity(input.after);
    const params:Wire[]=[batchId,ownerId];
    const bind=(value:Wire)=>{params.push(value);return '?'+params.length;};
    let filterValues=0;
    const predicates=input.where.map(filter=>{
      if(!plain(filter)||typeof filter.column!=='string'||!Object.hasOwn(table.columns,filter.column)||!['eq','in','lt','lte','gt','gte'].includes(filter.op as string))throw new Error('Invalid reviewer predicate');
      const op=filter.op as string,type=table.columns[filter.column]!,column='t.'+quote(filter.column);
      const keys=op==='in'?['column','op','values']:['column','op','value'];
      if(Object.keys(filter).length!==3||Object.keys(filter).some(k=>!keys.includes(k)))throw new Error('Invalid reviewer predicate fields');
      if(op==='in'){
        if(!Array.isArray(filter.values)||!filter.values.length||filter.values.length>64)throw new Error('Invalid reviewer IN bound');
        filterValues+=filter.values.length;
        if(type==='real')return reviewRealPredicate(column,'in',filter.values,bind);
        return column+' IN('+filter.values.map(value=>bind(scalar(value,type))).join(',')+')';
      }
      if(op!=='eq'&&!['uuid','timestamp with time zone','integer','smallint','real'].includes(type))throw new Error('Range filter requires ordered native scalar');
      filterValues++;
      if(type==='real')return reviewRealPredicate(column,op as 'eq'|'lt'|'lte'|'gt'|'gte',[filter.value],bind);
      const operator=op==='eq'?'IS':({lt:'<',lte:'<=',gt:'>',gte:'>='} as Record<string,string>)[op]!;
      return column+' '+operator+' '+bind(scalar(filter.value,type));
    });
    const beforeIdentity=params.length;
    if(identityQuery)predicates.push(identityQuery.predicate(value=>bind(value)));
    filterValues+=params.length-beforeIdentity;
    const profile=identityQuery?.profile?bind(identityQuery.profile):null;
    const profileCheck=profile?'EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id='+profile+')':'1';
    if(filterValues>80)throw new Error('Reviewer filter values exceed80');
    if(after)predicates.push('t.'+quote(table.key)+'>'+bind(after));
    const take=bind(limit),lookahead=bind(limit+1);
    signal?.throwIfAborted();
    const statement=`WITH authority AS MATERIALIZED(
      SELECT EXISTS(SELECT 1 FROM cursor_review__batches WHERE id=?1 AND owner_id=?2 AND state='running' AND lease_until>${clock}) authorized,${profileCheck} profile_verified),
      selected AS MATERIALIZED(SELECT t.${quote(table.key)} key,${d1JsonObjectSql(columns.map(c=>[c,'t.'+quote(c)] as const))} wire
        FROM ${quote('public__'+input.table)} t CROSS JOIN authority WHERE authority.authorized=1 AND authority.profile_verified=1 AND ${predicates.join(' AND ')} ORDER BY t.${quote(table.key)} LIMIT ${lookahead}),
      page AS MATERIALIZED(SELECT key,wire FROM selected ORDER BY key LIMIT ${take}),
      budget AS(SELECT coalesce(sum(length(CAST(wire AS BLOB))),0)+count(*)+2 size FROM page)
      SELECT (SELECT authorized FROM authority) authorized,(SELECT profile_verified FROM authority) profile_verified,
        (SELECT size>49152 FROM budget) oversized,
        CASE WHEN (SELECT size FROM budget)<=49152 THEN coalesce((SELECT json_group_array(json(wire)) FROM page),'[]') END wire,
        CASE WHEN (SELECT count(*) FROM selected)>${take} THEN (SELECT max(key) FROM page) END next`;
    const result=await withD1YouTubeCommit(3000,()=>binding.batch([binding.prepare(statement).bind(...params)]),signal);
    if(!Array.isArray(result)||result.length!==1||bytes(JSON.stringify(result))>131072)throw new Error('Unknown reviewer read receipt');
    const receipt=result[0];
    if(!receipt||receipt.success!==true||receipt.meta?.changes!==0||!Array.isArray(receipt.results)||receipt.results.length!==1)throw new Error('Invalid reviewer read receipt');
    const row=receipt.results[0] as Record<string,unknown>;
    if(!plain(row)||Object.keys(row).sort().join(',')!=='authorized,next,oversized,profile_verified,wire'||row.authorized!==1)throw new Error('Reviewer ownership missing or expired');
    if(row.profile_verified!==1)throw new Error('Unverified identity text profile');
    if(row.oversized===1&&row.wire===null)throw new Error('Reviewer page too large; narrow projection or page size');
    if(row.oversized!==0||typeof row.wire!=='string'||bytes(row.wire)>49152||(row.next!==null&&(typeof row.next!=='string'||!uuid.test(row.next))))throw new Error('Invalid reviewer page receipt');
    const rows:unknown=JSON.parse(row.wire),keys=[...columns].sort().join(',');
    if(!Array.isArray(rows)||rows.length>limit||rows.some(value=>!plain(value)||Object.keys(value).sort().join(',')!==keys||Object.values(value).some(v=>v!==null&&typeof v!=='string'&&(typeof v!=='number'||!Number.isFinite(v)))))throw new Error('Invalid reviewer row receipt');
    for(const value of rows)for(const k of columns)if(value[k]!==null&&table.columns[k]==='real')value[k]=reviewRealDecimal(value[k]);
    return {rows:rows as Record<string,Wire>[],column_types:Object.fromEntries(columns.map(c=>[c,table.columns[c]!])),next:row.next as string|null};
  };
  return {
    read:(batch:string,owner:string,input:unknown,signal?:AbortSignal)=>execute(batch,owner,input,signal),
    lookupIdentities:async(batch:string,owner:string,input:unknown,signal?:AbortSignal)=>{
      const query=parseCursorIdentityQuery(input);return execute(batch,owner,query.query,signal,query);
    },
  };
}
