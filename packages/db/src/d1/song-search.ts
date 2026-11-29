import type {AnyD1Database} from 'drizzle-orm/d1';
import {postgresTrigrams,POSTGRES_TEXT_PROFILE} from './postgres-trigram';
import {prepareSongSearchWithTokenizer,songSearchQuery,SONG_SEARCH_MAX_BYTES,SONG_SEARCH_POSTING_BUDGET,type SongSearchOptions} from './song-search-core.mjs';
export {songSearchQuery,SONG_SEARCH_COMMAND_BYTES} from './song-search-core.mjs';
export type {SongSearchOptions} from './song-search-core.mjs';
export const prepareSongSearch=(entries:{id:string;title:string}[])=>prepareSongSearchWithTokenizer(entries,postgresTrigrams);
export function validateSongSearchOptions(options:SongSearchOptions) {
 if(options.textProfile!==POSTGRES_TEXT_PROFILE.id)throw Error('Unverified song text profile');
 if(options.similarityThreshold!==0.3)throw Error('Unverified song similarity threshold');
 const budget=options.postingBudget??SONG_SEARCH_POSTING_BUDGET;
 if(!Number.isInteger(budget)||budget<1||budget>SONG_SEARCH_POSTING_BUDGET)throw Error('Invalid song posting budget');
}
/** Caller supplies its existing abort/deadline lifetime around this single RPC. */
export async function readSongSearch(binding:Pick<AnyD1Database,'prepare'|'batch'>,q:string,limit:number,options:SongSearchOptions) {
 validateSongSearchOptions(options);
 const query=songSearchQuery({...options,tokens:postgresTrigrams(q),limit});
 const results=await binding.batch([binding.prepare(query.sql).bind(...query.params)]);
 if(!Array.isArray(results)||results.length!==1||results[0]?.success!==true||!Array.isArray(results[0].results)||results[0].results.length!==1||!Number.isSafeInteger(results[0].meta?.rows_read)||results[0].meta.rows_read<0||results[0].meta.rows_written!==0)throw Error('Invalid song search receipt');
 const row=results[0].results[0] as Record<string,unknown>;
 if(row.profile!==1)throw Error('Missing song search text profile');
 if(row.dirty!==0)throw Error('Song search index is dirty; freshness repair required');
 if(typeof row.visited!=='number'||!Number.isSafeInteger(row.visited)||row.visited<0||row.visited>(options.postingBudget??SONG_SEARCH_POSTING_BUDGET))throw Error('Song search posting budget exceeded');
 if(typeof row.wire!=='string'||!Number.isSafeInteger(row.bytes)||(row.bytes as number)>SONG_SEARCH_MAX_BYTES||new TextEncoder().encode(row.wire).length!==row.bytes)throw Error('Song search response byte bound/receipt');
 const parsed:unknown=JSON.parse(row.wire);
 if(!Array.isArray(parsed)||parsed.length>limit||parsed.some(v=>!v||typeof v.id!=='string'||typeof v.canonicalTitle!=='string'||v.originalArtist!==null&&typeof v.originalArtist!=='string'||!['cover','original','group_release'].includes(v.songType)||typeof v.isVspoOriginal!=='boolean'||typeof v.score!=='number'||!Number.isFinite(v.score)||v.score<Math.fround(0.3)||v.score>1))throw Error('Invalid song search DTO receipt');
 return parsed.map(({score:_score,...row})=>row) as {id:string;canonicalTitle:string;originalArtist:string|null;songType:'cover'|'original'|'group_release';isVspoOriginal:boolean}[];
}
