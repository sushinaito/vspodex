import type {AnyD1Database} from 'drizzle-orm/d1';
import {POSTGRES_TEXT_PROFILE,postgresLower,assertPostgresMatchText,withD1YouTubeCommit} from '@tsukimi/db/d1';
import type {NativeClassifierIdentityStore,ClassifierRoster,ExternalDiscoveryResult} from './identity-store';
import type {ExtractedExternal} from '../extract-external-streamers';

type Binding=Pick<AnyD1Database,'prepare'|'batch'>;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const bytes=(s:string)=>new TextEncoder().encode(s).length;
const capCount=(from:string,cap:number)=>'(SELECT count(*) FROM(SELECT 1 FROM '+from+' LIMIT '+(cap+1)+'))>'+cap;
const rosterSql='SELECT CASE WHEN '+[
  capCount('public__channel WHERE is_active=1',512),
  capCount('public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id WHERE c.is_active=1',2048),
  capCount("public__external_streamer WHERE review_status='approved'",8192),
].join(' OR ')+" THEN json_object('overflow',1) ELSE json_object("+
  "'roster',json((SELECT json_group_array(json_object('channelId',id,'displayName',display_name,'aliases',json(aliases))) FROM(SELECT id,display_name,aliases FROM public__channel WHERE is_active=1 ORDER BY id))),"+
  "'rosterHandles',json((SELECT json_group_array(json_object('platform',platform,'handle',platform_handle,'platformChannelId',platform_channel_id)) FROM(SELECT l.platform,l.platform_handle,l.platform_channel_id FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id WHERE c.is_active=1 ORDER BY l.id))),"+
  "'externals',json((SELECT json_group_array(json_object('displayName',coalesce(display_name,raw_name),'aliases',json(aliases))) FROM public__external_streamer WHERE review_status='approved' AND trim(coalesce(display_name,raw_name))<>''))) END AS value";
function assertDiscovery(value:unknown):asserts value is ExternalDiscoveryResult {
  if(!value||typeof value!=='object')throw Error('Invalid discovery acknowledgement');
  const row=value as ExternalDiscoveryResult;
  if(!uuid.test(row.id)||(row.firstSeenStreamId!==null&&!uuid.test(row.firstSeenStreamId))||typeof row.linked!=='boolean'||typeof row.approved!=='boolean')throw Error('Invalid discovery acknowledgement');
}
function validateRoster(value:unknown):asserts value is ClassifierRoster {
  if(!value||typeof value!=='object')throw Error('Invalid roster bound/acknowledgement');
  const r=value as ClassifierRoster;
  if(!Array.isArray(r.roster)||r.roster.length>512||!Array.isArray(r.rosterHandles)||r.rosterHandles.length>2048||!Array.isArray(r.externals)||r.externals.length>8192)throw Error('Invalid roster bound/acknowledgement');
  const aliases=(a:unknown)=>{if(a===null)return;if(!Array.isArray(a)||a.some(v=>v!==null&&typeof v!=='string'))throw Error('Invalid roster aliases');for(const v of a)if(v!==null)assertPostgresMatchText(v);};
  for(const c of r.roster){if(!uuid.test(c.channelId))throw Error('Invalid roster ID');assertPostgresMatchText(c.displayName);aliases(c.aliases);}
  for(const c of r.rosterHandles){if(!['youtube','twitch'].includes(c.platform))throw Error('Invalid roster platform');for(const v of [c.handle,c.platformChannelId])if(v!=null)assertPostgresMatchText(v);}
  for(const c of r.externals){assertPostgresMatchText(c.displayName);aliases(c.aliases);}
}
const utf8=new TextEncoder();
function compareBytes(a:Uint8Array,b:Uint8Array):number {
  for(let i=0;i<Math.min(a.length,b.length);i++)if(a[i]!==b[i])return a[i]!-b[i]!;
  return a.length-b.length;
}
/** Inert explicit construction. Hosted source profile attestation is a separate
 * activation prerequisite; the five-minute cache belongs to the shared caller. */
export function createD1ClassifierIdentityStore(binding:Binding,options:{textProfile:string}):NativeClassifierIdentityStore {
  if(options.textProfile!==POSTGRES_TEXT_PROFILE.id)throw Error('Unverified identity text profile');
  async function read(sql:string,values:Array<string|number>,cap:number):Promise<unknown>{
    const out=await withD1YouTubeCommit(1000,async()=>await binding.prepare(
      'WITH payload AS MATERIALIZED('+sql+') SELECT length(CAST(value AS BLOB)) AS bytes,CASE WHEN length(CAST(value AS BLOB))<=? THEN value ELSE NULL END AS payload FROM payload WHERE EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?)'
    ).bind(...values,cap,options.textProfile).all());
    const row=out.results?.[0] as {bytes?:number;payload?:string}|undefined;
    if(!out.success||out.results?.length!==1||!row||typeof row.bytes!=='number'||row.bytes>cap||typeof row.payload!=='string'||bytes(row.payload)!==row.bytes)throw Error('Identity read bound or acknowledgement');
    return JSON.parse(row.payload) as unknown;
  }
  return {
    classifierIdentityStorage:'d1',
    async loadRoster(){
      const roster=await read(rosterSql,[],1048576);validateRoster(roster);
      // The deployed postgres.js text[] decoder exposes SQL NULL elements as
      // the string "NULL". Preserve prompt DTOs without changing stored arrays.
      for(const row of [...roster.roster,...roster.externals])if(row.aliases)row.aliases=row.aliases.map(value=>value??'NULL');
      // PostgreSQL source uses C collation: UTF-8 bytes, not JS UTF-16 sort or
      // localeCompare. Scalar lower is also explicitly pinned to the source.
      roster.externals=roster.externals.map(row=>({row,key:utf8.encode(postgresLower(row.displayName))})).sort((a,b)=>compareBytes(a.key,b.key)).map(v=>v.row);
      return roster;
    },
    async loadHostHandles(channelId:string){
      if(!uuid.test(channelId))throw Error('Invalid classifier host ID');
      const value=await read('SELECT CASE WHEN '+capCount('public__channel_platform_link WHERE channel_id=? AND platform_handle IS NOT NULL',2048)+
        " THEN json_object('overflow',1) ELSE json((SELECT json_group_array(platform_handle) FROM public__channel_platform_link WHERE channel_id=? AND platform_handle IS NOT NULL)) END AS value",[channelId,channelId],65536);
      if(!Array.isArray(value)||value.length>2048||value.some(v=>typeof v!=='string'))throw Error('Host handle bound or acknowledgement');
      return new Set((value as string[]).map(v=>postgresLower(v.replace(/^@/,''))));
    },
    async discover(input:ExtractedExternal,hostStreamId:string){
      if(!input||!uuid.test(hostStreamId)||!['youtube','twitch'].includes(input.platform))throw Error('Invalid external discovery input');
      // Capture primitive inputs before any asynchronous boundary.
      const external={rawName:input.rawName,platform:input.platform,platformHandle:input.platformHandle,platformChannelId:input.platformChannelId,channelUrl:input.channelUrl};
      for(const text of [external.rawName,external.channelUrl])assertPostgresMatchText(text);
      for(const text of [external.platformHandle,external.platformChannelId])if(text!==null)assertPostgresMatchText(text);
      const requestId=crypto.randomUUID(),request=JSON.stringify({profile:options.textProfile,newId:crypto.randomUUID(),external,hostStreamId,rawKey:postgresLower(external.rawName),handleKey:external.platformHandle===null?null:postgresLower(external.platformHandle),channelKey:external.platformChannelId===null?null:postgresLower(external.platformChannelId)});
      if(bytes(request)>16384)throw Error('External discovery input byte bound');
      const out=await withD1YouTubeCommit(1000,async()=>await binding.batch([
        binding.prepare('INSERT INTO app_classifier_discovery(id,request_id,request)VALUES(1,?,?)').bind(requestId,request),
        binding.prepare('SELECT request_id,wire FROM app_classifier_discovery WHERE id=1'),
        binding.prepare("UPDATE app_classifier_discovery SET final_ms=CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE id=1"),
      ]));
      const row=out[1]?.results?.[0] as {request_id?:string;wire?:string}|undefined;
      if(out.length!==3||out.some((v:{success:boolean})=>!v.success)||out[1]?.results?.length!==1||row?.request_id!==requestId||typeof row.wire!=='string'||bytes(row.wire)>4096)throw Error('Unknown discovery acknowledgement; do not retry');
      const result:unknown=JSON.parse(row.wire);assertDiscovery(result);return result;
    },
  };
}
