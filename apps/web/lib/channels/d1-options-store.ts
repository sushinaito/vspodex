import {currentQueryAbortSignal,type Platform} from '@tsukimi/db';
import {withD1YouTubeCommit} from '@tsukimi/db/d1';
import type {NativeWebBinding} from '@/lib/db/native-web-context';
interface ChannelOption {id:string;slug:string;displayName:string;avatarUrl:string|null;accentColor:string|null}
interface IndexOption extends ChannelOption {primaryPlatform:Platform;country:string|null;generation:string|null;legacyTeam:string|null;aliases:string[]|null}
const common='id,slug,display_name AS displayName,avatar_url AS avatarUrl,accent_color AS accentColor';
const encoder=new TextEncoder();
/** Public roster projections only. Callers retain their original Auth/cache gates. */
export function createD1RosterOptionsStore(binding:NativeWebBinding){
 async function read<T>(columns:string,limit:number,maximum:number):Promise<T[]>{
  return withD1YouTubeCommit(5000,async()=>{
   const receipts=await binding.batch([binding.prepare(`SELECT ${columns} FROM public__channel WHERE is_active=1 AND review_status='approved' ORDER BY display_name LIMIT ${limit}`)]);
   const r=receipts?.[0];
   if(!Array.isArray(receipts)||receipts.length!==1||r?.success!==true||!Array.isArray(r.results)||r.results.length>maximum||encoder.encode(JSON.stringify(receipts)).length>2*1024*1024||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||r.meta.rows_written!==0||!Number.isSafeInteger(r.meta.size_after)||r.meta.size_after<0)throw Error('Invalid native roster receipt; do not retry');
   return r.results as T[];
  },currentQueryAbortSignal());
 }
 function aliases(value:string|null):string[]|null {if(value===null)return null;const parsed:unknown=JSON.parse(value);if(!Array.isArray(parsed)||parsed.some(v=>typeof v!=='string'))throw Error('Invalid roster aliases');return parsed;}
 return {
  async welcomeOptions():Promise<(ChannelOption&{aliases:string[]|null})[]>{
   const rows=await read<ChannelOption&{aliases:string|null}>(common+',aliases',1001,1000);
   return rows.map(r=>({...r,aliases:aliases(r.aliases)}));
  },
  settingsOptions():Promise<ChannelOption[]>{return read(common,400,400)},
  async indexOptions():Promise<IndexOption[]>{
   const rows=await read<Omit<IndexOption,'aliases'>&{aliases:string|null}>(common+',primary_platform AS primaryPlatform,country,generation,legacy_team AS legacyTeam,aliases',1001,1000);
   return rows.map(r=>({...r,aliases:aliases(r.aliases)}));
  },
 };
}
