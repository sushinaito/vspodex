// Static SQL plus bounded parameter preparation. Runtime and importer share it.
const encoder=new TextEncoder(),size=v=>encoder.encode(typeof v==='string'?v:JSON.stringify(v)).length;
export const SONG_SEARCH_POSTING_BUDGET=20000;
export const SONG_SEARCH_MAX_BYTES=131072;
export const SONG_SEARCH_COMMAND_BYTES=1048576;
const expected="SELECT json_extract(j.value,'$.id') id,json_extract(j.value,'$.title') title,json_extract(j.value,'$.tokens') tokens FROM json_each(?) j";
const matching=`SELECT e.id,e.tokens FROM (${expected}) e JOIN public__song s ON s.id=e.id AND s.canonical_title=e.title JOIN app_song_search_document d ON d.song_id=s.id WHERE d.trigram_count IS NULL`;
const verificationSql=requireAll=>`WITH expected AS MATERIALIZED(${expected}) SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM expected e ${requireAll?'LEFT JOIN':'JOIN'} public__song s ON s.id=e.id LEFT JOIN app_song_search_document d ON d.song_id=s.id
 WHERE ${requireAll?'s.id IS NULL OR ':''}s.canonical_title IS NOT e.title OR d.trigram_count IS NULL OR d.trigram_count<>json_array_length(e.tokens)
 OR (SELECT count(*) FROM app_song_search_trigram t WHERE t.song_id=e.id)<>json_array_length(e.tokens)
 OR EXISTS(SELECT 1 FROM json_each(e.tokens) token WHERE NOT EXISTS(SELECT 1 FROM app_song_search_trigram t WHERE t.token=token.value AND t.song_id=e.id))
) THEN 1 ELSE json('invalid derived song index verification') END verified`;
// Conditional writers may skip planned IDs; imports must contain every ID.
export const songSearchVerificationSql=verificationSql(false);
export const songSearchImportVerificationSql=verificationSql(true);
/** Generates all postings itself; callers never provide trusted token/count data. */
export function prepareSongSearchWithTokenizer(entries,tokenize) {
 if(!Array.isArray(entries)||entries.length>1000)throw Error('Song search document bound');
 const ids=new Set();let tokenCount=0;
 const rows=entries.map(entry=>{
  if(!entry||typeof entry.id!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(entry.id)||ids.has(entry.id)||typeof entry.title!=='string')throw Error('Invalid song search document');
  ids.add(entry.id);const tokens=tokenize(entry.title);tokenCount+=tokens.length;return{id:entry.id,title:entry.title,tokens};
 });
 const payload=JSON.stringify(rows);
 const statements=[
  {sql:`DELETE FROM app_song_search_trigram WHERE song_id IN(SELECT id FROM (${matching}))`,params:[payload]},
  {sql:`INSERT INTO app_song_search_trigram(token,song_id) SELECT token.value,e.id FROM (${matching}) e JOIN json_each(e.tokens) token`,params:[payload]},
  {sql:`UPDATE app_song_search_document SET trigram_count=(SELECT json_array_length(e.tokens) FROM (${expected}) e WHERE e.id=song_id) WHERE song_id IN(SELECT id FROM (${matching}))`,params:[payload,payload]},
  {sql:songSearchVerificationSql,params:[payload]},
 ];
 const requestBytes=size(statements);
 if(requestBytes>SONG_SEARCH_COMMAND_BYTES)throw Error('Song search maintenance command byte bound');
 return {payload,statements,requestBytes,tokenCount,documents:rows.length};
}
/** One snapshot and one bounded token-index scan; no whole-title transfer. */
export function songSearchQuery({tokens,limit,textProfile,similarityThreshold=0.3,postingBudget=SONG_SEARCH_POSTING_BUDGET}) {
 if(!Array.isArray(tokens)||tokens.length>65537||tokens.some((x,i)=>typeof x!=='string'||!/^[0-9a-f]{6}$/.test(x)||i>0&&tokens[i-1]>=x))throw Error('Invalid query trigram tokens');
 if(!Number.isInteger(limit)||limit<0||limit>50||!Number.isInteger(postingBudget)||postingBudget<1||postingBudget>SONG_SEARCH_POSTING_BUDGET)throw Error('Invalid song search bound');
 if(similarityThreshold!==0.3)throw Error('Unverified song similarity threshold');
 const sql=`WITH gate AS MATERIALIZED(
 SELECT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=?) profile,
 EXISTS(SELECT 1 FROM app_song_search_document INDEXED BY app_song_search_dirty WHERE trigram_count IS NULL LIMIT 1) dirty),
 postings AS MATERIALIZED(SELECT t.song_id FROM gate CROSS JOIN json_each(?) q CROSS JOIN app_song_search_trigram t ON t.token=q.value WHERE gate.profile=1 AND gate.dirty=0 LIMIT ?),
 usage AS MATERIALIZED(SELECT count(*) visited FROM postings),
 shared AS MATERIALIZED(SELECT song_id,count(*) c FROM postings WHERE (SELECT visited FROM usage)<=? GROUP BY song_id),
 ratios AS MATERIALIZED(SELECT s.song_id,c,?+d.trigram_count-c denominator FROM shared s JOIN app_song_search_document d ON d.song_id=s.song_id WHERE 4*c>=?+d.trigram_count-c),
 scaled AS MATERIALIZED(SELECT *,CASE WHEN 2*c<denominator THEN 33554432 ELSE 16777216 END scale FROM ratios WHERE denominator>0),
 rounding AS MATERIALIZED(SELECT *,CAST(c*scale/denominator AS INTEGER) quotient,(c*scale)%denominator remainder FROM scaled),
 scores AS MATERIALIZED(SELECT song_id,(quotient+CASE WHEN 2*remainder>denominator OR (2*remainder=denominator AND quotient%2=1) THEN 1 ELSE 0 END)/CAST(scale AS REAL) score FROM rounding),
 winners AS MATERIALIZED(SELECT song_id,score FROM scores WHERE score>=? ORDER BY score DESC,song_id LIMIT ?),
 payload AS MATERIALIZED(SELECT json_group_array(json_object('id',ranked.id,'canonicalTitle',ranked.canonical_title,'originalArtist',ranked.original_artist,'songType',ranked.song_type,'isVspoOriginal',json(CASE WHEN ranked.is_vspo_original=1 THEN 'true' ELSE 'false' END),'score',ranked.score)) wire FROM(SELECT s.id,s.canonical_title,s.original_artist,s.song_type,s.is_vspo_original,w.score FROM winners w JOIN public__song s ON s.id=w.song_id ORDER BY w.score DESC,w.song_id) ranked)
 SELECT profile,dirty,visited,length(CAST(wire AS BLOB)) bytes,CASE WHEN length(CAST(wire AS BLOB))<=${SONG_SEARCH_MAX_BYTES} THEN wire END wire FROM gate CROSS JOIN usage CROSS JOIN payload`;
 const params=[textProfile,JSON.stringify(tokens),postingBudget+1,postingBudget,tokens.length,tokens.length,Math.fround(similarityThreshold),limit];
 if(size({sql,params})>SONG_SEARCH_COMMAND_BYTES)throw Error('Song search query byte bound');
 return {sql,params};
}
