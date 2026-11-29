import {isOrgChannelSlug} from '@tsukimi/db';
import {assertPostgresMatchText,postgresLower,postgresTrigrams,postgresTrigramSimilarity,POSTGRES_TEXT_PROFILE} from '@tsukimi/db/d1';
import type {PreparedD1CollaboratorMatchStore,ExternalNameCandidate} from './collaborator-match-store';

type Aliases=(string|null)[]|null;
interface ChannelNames {id:string;display_name:string;slug:string;is_active:boolean;aliases:Aliases;x_handle:string|null;sub_x_handle:string|null}
interface PlatformName {channel_id:string;platform_handle:string|null}
interface ExternalNames extends ExternalNameCandidate {platform_handle:string|null;review_status:'approved'|'pending'|'rejected'}
export interface CollaboratorNameCatalog {channels:ChannelNames[];links:PlatformName[];externals:ExternalNames[]}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// PostgreSQL UUID input accepts uppercase, braces and optional four-digit separators.
function argumentUuid(value:string):string {
  const match=/^(\{)?([a-fA-F0-9]{4}(?:-?[a-fA-F0-9]{4}){7})(\})?$/.exec(value);
  if (!match || Boolean(match[1])!==Boolean(match[3])) throw new Error('Invalid collaborator UUID argument');
  const hex=match[2]!.replaceAll('-','').toLowerCase();
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
const strip=(s:string)=>s.startsWith('@')?s.slice(1):s;
const strings=(s:readonly (string|null)[])=>s.filter((v):v is string=>v!==null);
const trimSpaces=(s:string)=>s.replace(/^ +| +$/g,'');

/** No database connection, timer, SQL translator or runtime activation. The
 * caller must attest the source profile before using this for hosted writes.
 * Acquire current data and fence catalogJson in the later atomic writer. */
export function createPreparedD1CollaboratorMatchStore(input:CollaboratorNameCatalog,textProfile:string):PreparedD1CollaboratorMatchStore {
  if (textProfile!==POSTGRES_TEXT_PROFILE.id) throw new Error('Unverified collaborator text profile');
  if (!input || !Array.isArray(input.channels) || input.channels.length>512
    || !Array.isArray(input.links) || input.links.length>2048
    || !Array.isArray(input.externals) || input.externals.length>8192) throw new Error('Collaborator catalog bound exceeded');
  const catalogJson=JSON.stringify(input);
  if (new TextEncoder().encode(catalogJson).length>1048576) throw new Error('Collaborator catalog byte bound exceeded');
  const catalog=JSON.parse(catalogJson) as CollaboratorNameCatalog;
  const text=(value:unknown,nullable=true)=>{
    if (value===null && nullable) return;
    if (typeof value!=='string') throw new Error('Invalid collaborator text');
    assertPostgresMatchText(value);
  };
  const aliases=(value:Aliases)=>{
    if (value===null) return;
    if (!Array.isArray(value) || value.length>128) throw new Error('Collaborator alias bound exceeded');
    value.forEach(v=>text(v));
  };
  const keys=(value:object,names:string[])=>{
    if (Object.keys(value).length!==names.length || names.some(k=>!Object.hasOwn(value,k))) throw new Error('Invalid collaborator projection');
  };
  const checkId=(value:string)=>{if (!uuid.test(value)) throw new Error('Invalid collaborator ID');};
  const seen=new Set<string>();
  for (const c of catalog.channels) {
    keys(c,['id','display_name','slug','is_active','aliases','x_handle','sub_x_handle']);checkId(c.id);
    if (seen.has(c.id)) throw new Error('Duplicate collaborator channel');seen.add(c.id);
    text(c.display_name,false);text(c.slug,false);text(c.x_handle);text(c.sub_x_handle);aliases(c.aliases);
    if (typeof c.is_active!=='boolean') throw new Error('Invalid collaborator activity');
  }
  for (const c of catalog.links) {
    keys(c,['channel_id','platform_handle']);checkId(c.channel_id);text(c.platform_handle);
    if (!seen.has(c.channel_id)) throw new Error('Unresolved collaborator platform channel');
  }
  seen.clear();
  for (const e of catalog.externals) {
    keys(e,['id','display_name','raw_name','aliases','platform_handle','review_status']);checkId(e.id);
    if (seen.has(e.id)) throw new Error('Duplicate external collaborator');seen.add(e.id);
    text(e.display_name);text(e.raw_name);text(e.platform_handle);aliases(e.aliases);
    if (!['approved','pending','rejected'].includes(e.review_status)) throw new Error('Invalid collaborator approval');
  }
  const handles=new Map<string,string[]>();
  for (const link of catalog.links) if (link.platform_handle!==null) {
    const values=handles.get(link.channel_id)??[];values.push(strip(link.platform_handle));handles.set(link.channel_id,values);
  }
  const compile=(fields:string[])=>fields.map(postgresTrigrams);
  const channels=catalog.channels.filter(c=>!isOrgChannelSlug(c.slug)).map(c=>({
    ...c,names:strings([c.display_name,...(c.aliases??[])]),
    trigrams:compile([...strings([c.display_name,c.slug,...(c.aliases??[])]),...strings([c.x_handle,c.sub_x_handle]).map(strip),...(handles.get(c.id)??[])]),
  }));
  const externals=catalog.externals.filter(e=>e.review_status==='approved').map(e=>({
    ...e,names:strings([e.display_name,e.raw_name,...(e.aliases??[])]),
    trigrams:compile([...strings([e.display_name,e.raw_name,...(e.aliases??[])]),...strings([e.platform_handle]).map(strip)]),
  }));
  const eligible=(host:string|null)=>{
    const excluded=new Set((host?handles.get(argumentUuid(host))??[]:[]).map(postgresLower));
    return externals.filter(e=>!excluded.has(postgresLower(strip(e.platform_handle??''))));
  };
  const score=(fields:string[][],needle:string[])=>fields.reduce((best,field)=>Math.max(best,postgresTrigramSimilarity(field,needle)),0);
  const top=(rows:{id:string;trigrams:string[][]}[],name:string)=>{
    const needle=postgresTrigrams(name);
    return rows.map(c=>({id:c.id,score:score(c.trigrams,needle)})).sort((a,b)=>b.score-a.score||(a.id<b.id?-1:a.id>b.id?1:0)).slice(0,1);
  };
  const contains=(fields:string[],needle:string)=>fields.some(f=>postgresLower(f).includes(needle));
  return Object.freeze({
    collaboratorStorage:'prepared-d1' as const,catalogJson,
    async containsChannel(id:string,name:string) {
      const canonical=argumentUuid(id),needle=postgresLower(name),row=channels.find(c=>c.id===canonical && contains(c.names,needle));
      return row?[{id:row.id}]:[];
    },
    async scoreChannel(id:string,name:string) {const canonical=argumentUuid(id);return top(channels.filter(c=>c.id===canonical),name);},
    async topChannel(name:string,host:string|null) {const canonical=host?argumentUuid(host):null;return top(channels.filter(c=>c.is_active && c.id!==canonical),name);},
    async externalSubstring(name:string,host:string|null) {
      const needle=postgresLower(name),exact=postgresLower(trimSpaces(name));
      return eligible(host).filter(e=>contains(e.names,needle)).map(e=>({e,exact:e.names.some(v=>postgresLower(trimSpaces(v))===exact)}))
        .sort((a,b)=>Number(b.exact)-Number(a.exact)||(a.e.id<b.e.id?-1:a.e.id>b.e.id?1:0)).slice(0,20)
        .map(({e})=>({id:e.id,display_name:e.display_name,raw_name:e.raw_name,aliases:e.aliases===null?null:[...e.aliases]}));
    },
    async topExternal(name:string,host:string|null) {return top(eligible(host),name);},
  });
}
