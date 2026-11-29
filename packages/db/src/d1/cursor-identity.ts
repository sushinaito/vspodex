import {postgresLower,POSTGRES_TEXT_PROFILE} from './postgres-trigram';
import {postgresLowerSql} from './postgres-lower-sql.mjs';

const fields:Readonly<Record<string,readonly string[]>>={
  channel:['display_name','slug','aliases','x_handle','sub_x_handle'],
  channel_platform_link:['platform_channel_id','platform_handle'],
  external_streamer:['raw_name','display_name','aliases','platform_handle','platform_channel_id','channel_url','secondary_handle','secondary_channel_id','secondary_channel_url'],
};
const indexed=new Set(['raw_name','platform_handle','platform_channel_id','secondary_handle','secondary_channel_id']);
const plain=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&[null,Object.prototype].includes(Object.getPrototypeOf(v));
export function parseCursorIdentityQuery(input:unknown) {
  if(!plain(input)||Object.keys(input).some(k=>!['table','columns','terms','fields','match','case_sensitive','where','limit','after'].includes(k))||
    typeof input.table!=='string'||!Object.hasOwn(fields,input.table)||new TextEncoder().encode(JSON.stringify(input)).byteLength>16384)throw new Error('Invalid identity lookup shape');
  const table=input.table;
  if(!Array.isArray(input.fields)||!input.fields.length||input.fields.length>fields[table]!.length||
    new Set(input.fields).size!==input.fields.length||input.fields.some(f=>typeof f!=='string'||!fields[table]!.includes(f)))throw new Error('Invalid identity lookup fields');
  if(!Array.isArray(input.terms)||input.terms.length<1||input.terms.length>4||input.terms.some(t=>typeof t!=='string'||[...t].length<1||[...t].length>512))throw new Error('Identity lookup requires1..4bounded terms');
  if(!['exact','contains'].includes(input.match as string)||(input.case_sensitive!==undefined&&typeof input.case_sensitive!=='boolean'))throw new Error('Invalid identity matching mode');
  const terms=input.terms as string[],sensitive=input.case_sensitive??false;
  // Validation also rejects NUL/invalid UTF-8 in explicitly sensitive queries.
  const folded=terms.map(postgresLower),queryTerms=sensitive?terms:folded;
  return {
    query:{table:input.table,columns:input.columns,where:input.where??[],limit:input.limit,after:input.after},
    profile:sensitive?null:POSTGRES_TEXT_PROFILE.id,
    predicate(bind:(value:string)=>string) {
      const params=queryTerms.map(bind),match=(value:string)=>input.match==='exact'?value+' IN('+params.join(',')+')':
        '('+params.map(term=>'instr('+value+','+term+')>0').join(' OR ')+')';
      const fold=(value:string)=>sensitive?value:postgresLowerSql(value);
      return '('+(input.fields as string[]).map(field=>{
        if(!sensitive&&input.table==='external_streamer'&&indexed.has(field)){
          // Existing (lane,value) identity indexes avoid a full person scan for
          // exact raw-name/handle/ID lookups. Do not rebuild an identity catalog.
          return `t.id IN(SELECT owner_id FROM app_external_identity_key WHERE lane='${field}' AND ${match('value')})`;
        }
        if(field==='aliases')return 'EXISTS(SELECT 1 FROM json_each(t."aliases") alias WHERE alias.type=\'text\' AND '+match(fold('alias.value'))+')';
        return match(fold('t."'+field+'"'));
      }).join(' OR ')+')';
    },
  };
}
