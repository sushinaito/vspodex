import type {AnyD1Database} from 'drizzle-orm/d1';
type Binding=Pick<AnyD1Database,'prepare'|'batch'>;

/** Tournament rosters (table app_tournament_roster, scripts/d1-migration/tournament-roster-schema.mjs): the daily
 * reviewer saves each team's roster from public sources; the instant reviewer looks it up, so an abbreviated team
 * name in a title ("CC NEXT") resolves to its members without a web search. */
export interface TournamentRosterInput {
  action:'upsert'|'delete'; tag:string; team:string; tier:string; reason:string;
  aliases?:string[]; members?:Array<{name:string;role:string}>; sources?:string[];
}
export type TournamentRosterResult={status:'applied'|'unchanged'|'missing'|'invalid_roster'|'roster_limit';changed:number};
/** Rows the table may hold; a new team beyond it is refused (an existing one can still be corrected). */
export const TOURNAMENT_ROSTER_LIMIT=500;
const TAG=/^[a-z0-9-]{1,32}$/;
const text=(v:unknown,min:number,max:number)=>typeof v==='string'&&v.trim()===v&&v.length>=min&&v.length<=max;
/** Text as the lookup, the instant reviewer's check and the duplicate rules compare it: NFKC (a full-width title form
 * is the same text), case-folded, spacing collapsed. */
export const foldRosterText=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const unique=(xs:string[])=>new Set(xs.map(foldRosterText)).size===xs.length;
/** An https URL whose authority follows https:// directly: a dotted host name, no credentials (not merely the prefix;
 * the URL parser alone would read https:///path as host "path"). */
const SOURCE=/^https:\/\/[^\s\/?#@:]*\.[^\s\/?#@:]+(?::\d{1,5})?(?:[\/?#]\S*)?$/;
const httpsSource=(s:string)=>{if(!SOURCE.test(s))return false;try{const u=new URL(s);return u.protocol==='https:'&&u.hostname.includes('.')&&!u.username&&!u.password;}catch{return false;}};

/** The members, aliases, sources and search text as stored, or null when the roster is invalid. */
function normalize(i:TournamentRosterInput):{aliases:string;members:string;sources:string;search:string}|null {
  const aliases=i.aliases??[],members=i.members,sources=i.sources;
  if(!Array.isArray(aliases)||aliases.length>8||!aliases.every(a=>text(a,1,40))||!unique(aliases))return null;
  if(!Array.isArray(members)||members.length<1||members.length>8)return null;
  if(!members.every(p=>p&&typeof p==='object'&&Object.keys(p).sort().join(',')==='name,role'&&text(p.name,1,60)&&text(p.role,0,16)))return null;
  if(!unique(members.map(p=>p.name)))return null;
  if(!Array.isArray(sources)||sources.length<1||sources.length>5||!sources.every(s=>text(s,9,300)&&httpsSource(s))||!unique(sources))return null;
  // One line per name, decoded (not JSON), so a lookup term matches a name and never spans two of them.
  const search=[i.tag,i.team,...aliases,...members.map(p=>p.name)].map(foldRosterText).join('\n');
  return {aliases:JSON.stringify(aliases),members:JSON.stringify(members.map(p=>({name:p.name,role:p.role}))),sources:JSON.stringify(sources),search};
}

const UPSERT=`INSERT INTO app_tournament_roster(tag,team,tier,aliases,members,sources,search,updated_ms)
 SELECT ?1,?2,?3,?4,?5,?6,?7,CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE EXISTS(SELECT 1 FROM app_tournament_roster WHERE tag=?1 AND team=?2 AND tier=?3) OR (SELECT count(*) FROM app_tournament_roster)<${TOURNAMENT_ROSTER_LIMIT}
 ON CONFLICT(tag,team,tier) DO UPDATE SET aliases=excluded.aliases,members=excluded.members,sources=excluded.sources,search=excluded.search,updated_ms=excluded.updated_ms
 WHERE aliases IS NOT excluded.aliases OR members IS NOT excluded.members OR sources IS NOT excluded.sources OR search IS NOT excluded.search`;
const STATE=`SELECT EXISTS(SELECT 1 FROM app_tournament_roster WHERE tag=?1 AND team=?2 AND tier=?3) present,(SELECT count(*) FROM app_tournament_roster) rows`;
const DELETE='DELETE FROM app_tournament_roster WHERE tag=?1 AND team=?2 AND tier=?3';

/** Save or delete one team roster. Writes go through one batch (the corrections binding fences every batch). */
export async function editD1TournamentRoster(binding:Binding,input:TournamentRosterInput):Promise<TournamentRosterResult> {
  const i=input as Partial<TournamentRosterInput>;
  if((i.action!=='upsert'&&i.action!=='delete')||typeof i.tag!=='string'||!TAG.test(i.tag)||!text(i.team,1,80)||!text(i.tier,0,24))return {status:'invalid_roster',changed:0};
  const key=[i.tag,i.team,i.tier];
  if(i.action==='delete'){
    const [r]=await binding.batch([binding.prepare(DELETE).bind(...key)]) as Array<{meta?:{changes?:number}}>;
    return (r?.meta?.changes??0)>0?{status:'applied',changed:1}:{status:'missing',changed:0};
  }
  const stored=normalize(input);
  if(!stored)return {status:'invalid_roster',changed:0};
  const [state,write]=await binding.batch([binding.prepare(STATE).bind(...key),binding.prepare(UPSERT).bind(...key,stored.aliases,stored.members,stored.sources,stored.search)]) as Array<{results?:Array<Record<string,unknown>>;meta?:{changes?:number}}>;
  if((write?.meta?.changes??0)>0)return {status:'applied',changed:1};
  const before=state?.results?.[0];
  return !before?.present&&Number(before?.rows)>=TOURNAMENT_ROSTER_LIMIT?{status:'roster_limit',changed:0}:{status:'unchanged',changed:0};
}

/** Rosters the instant reviewer is shown per lookup; the query returns one more, so it can say that more matched. */
export const TOURNAMENT_ROSTER_LOOKUP_ROWS=5;
/** The instant reviewer's read: the teams whose tag, team, aliases or member names contain the term, matched as a plain
 * substring of the stored search text (decoded and folded like the term). instr, not LIKE: D1 refuses a LIKE pattern
 * over 50 bytes (about 16 Japanese characters), and a substring needs no escaping. */
export const TOURNAMENT_ROSTER_LOOKUP_SQL=`/* roster */ SELECT tag,team,tier,aliases,members,sources FROM app_tournament_roster
 WHERE ?1<>'' AND instr(search,?1)>0
 ORDER BY updated_ms DESC LIMIT ${TOURNAMENT_ROSTER_LOOKUP_ROWS+1}`;
/** The lookup term, folded like the search text (never shortened: a shortened term could match a different name). */
export const rosterSearchTerm=(term:string)=>foldRosterText(term);
