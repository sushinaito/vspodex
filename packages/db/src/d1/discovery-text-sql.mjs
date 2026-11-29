const composite=`CASE WHEN c.starter BETWEEN 4352 AND 4370 AND n.cp BETWEEN 4449 AND 4469 THEN 44032+((c.starter-4352)*21+n.cp-4449)*28
 WHEN c.starter BETWEEN 44032 AND 55203 AND(c.starter-44032)%28=0 AND n.cp BETWEEN 4519 AND 4546 THEN c.starter+n.cp-4519 ELSE p.cp END`;
const combines=`c.last_class<n.cls AND(${composite}) IS NOT NULL`;
const whitespace=[9,10,11,12,13,32,160,5760,...Array.from({length:11},(_,i)=>8192+i),8232,8233,8239,8287,12288,65279];

// Each stage processes keyed inputs in one flat CTE pipeline. Nesting a complete
// scalar normalizer for every alias/window exceeds D1's SQL expression limits.
// Inputs are static application SQL; data values remain bound by the caller.
const normalization=(fold=false)=>{
 const scalar=cp=>fold?`coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=(${cp})),lower(char(${cp})))`:`char(${cp})`;
 return `
 dt_chars(k,i,cp) AS(SELECT k,1,unicode(substr(v,1,1)) FROM dt_inputs WHERE v<>'' AND length(CAST(v AS BLOB))<>length(v)
 UNION ALL SELECT c.k,c.i+1,unicode(substr(v,c.i+1,1)) FROM dt_chars c JOIN dt_inputs x ON x.k=c.k WHERE c.i<length(v)),
 dt_needs AS MATERIALIZED(SELECT DISTINCT k FROM dt_chars c WHERE EXISTS(SELECT 1 FROM app_discovery_quick_check q WHERE q.cp=c.cp)${fold?' OR EXISTS(SELECT 1 FROM app_postgres_lower m WHERE m.scalar=c.cp AND m.scalar>127)':''}),
 dt_decomposed AS MATERIALIZED(SELECT c.k,c.i,CAST(j.key AS INTEGER) part,CAST(j.value AS INTEGER) cp
 FROM dt_chars c JOIN dt_needs need ON need.k=c.k LEFT JOIN app_discovery_decomposition d ON d.cp=c.cp
 JOIN json_each(CASE WHEN c.cp BETWEEN 44032 AND 55203 THEN
 CASE WHEN(c.cp-44032)%28=0 THEN json_array(4352+CAST((c.cp-44032)/588 AS INTEGER),4449+CAST(((c.cp-44032)%588)/28 AS INTEGER))
 ELSE json_array(4352+CAST((c.cp-44032)/588 AS INTEGER),4449+CAST(((c.cp-44032)%588)/28 AS INTEGER),4519+(c.cp-44032)%28) END
 ELSE coalesce(d.parts,json_array(c.cp)) END) j),
 dt_classes AS(SELECT d.*,coalesce(c.cls,0) cls FROM dt_decomposed d LEFT JOIN app_discovery_combining c ON c.cp=d.cp),
 dt_segments AS(SELECT *,sum(cls=0)OVER(PARTITION BY k ORDER BY i,part) segment FROM dt_classes),
 dt_ordered AS MATERIALIZED(SELECT k,row_number()OVER(PARTITION BY k ORDER BY segment,cls,i,part) ordinal,cp,cls FROM dt_segments),
 dt_composed(k,i,starter,starter_at,last_class,output_count,slot,cp) AS(SELECT k,1,cp,1,-1,1,1,cp FROM dt_ordered WHERE ordinal=1
 UNION ALL SELECT n.k,n.ordinal,
 CASE WHEN ${combines} THEN ${composite} WHEN n.cls=0 THEN n.cp ELSE c.starter END,
 CASE WHEN ${combines} THEN c.starter_at WHEN n.cls=0 THEN c.output_count+1 ELSE c.starter_at END,
 CASE WHEN ${combines} THEN c.last_class WHEN n.cls=0 THEN -1 ELSE n.cls END,
 c.output_count+CASE WHEN ${combines} THEN 0 ELSE 1 END,
 CASE WHEN ${combines} THEN c.starter_at ELSE c.output_count+1 END,
 CASE WHEN ${combines} THEN ${composite} ELSE n.cp END
 FROM dt_composed c JOIN dt_ordered n ON n.k=c.k AND n.ordinal=c.i+1 LEFT JOIN app_discovery_composition p ON p.a=c.starter AND p.b=n.cp),
 dt_last AS MATERIALIZED(SELECT k,slot,max(i) i FROM dt_composed GROUP BY k,slot),
 dt_finished AS MATERIALIZED(SELECT k,group_concat(value,'') v FROM(SELECT c.k,c.slot,${scalar('c.cp')} value FROM dt_composed c JOIN dt_last l ON l.k=c.k AND l.i=c.i ORDER BY c.k,c.slot) GROUP BY k),
 dt_normal AS MATERIALIZED(SELECT x.k,CASE WHEN x.v IS NULL THEN NULL WHEN need.k IS NULL THEN ${fold?'lower(x.v)':'x.v'}
 ELSE coalesce(f.v,'') END v FROM dt_inputs x LEFT JOIN dt_needs need ON need.k=x.k LEFT JOIN dt_finished f ON f.k=x.k)`;
};

/** Pinned PostgreSQL17.5 NFKC including canonical order and composition. */
export const postgresNfkcSql=value=>`(WITH RECURSIVE dt_inputs(k,v) AS MATERIALIZED(SELECT 0,${value}),${normalization()} SELECT v FROM dt_normal)`;
/** PostgreSQL scalar lowercase, including its non-contextual Greek sigma. */
export const postgresNfkcLowerSql=value=>`(WITH RECURSIVE dt_inputs(k,v) AS MATERIALIZED(SELECT 0,${value}),${normalization(true)} SELECT v FROM dt_normal)`;

/** Exact source party-name collision key: NFKC, PostgreSQL lowercase, strip
 * whitespace/BOM, then one trailing honorific. Normalize all selected mappings
 * before identity/output limits, including approved roster mappings.
 */
export const postgresPartyNameCtes=(sources,{prefix='pn'}={})=>{
 if(!/^[a-z][a-z0-9_]*$/.test(prefix))throw Error('Invalid party SQL stage');
 const endings=['先輩','さん','ちゃん','くん','君','様','さま'];
 return `dt_inputs(k,v) AS MATERIALIZED(SELECT id,value FROM(${sources})),${normalization(true)},
 dt_compacting(k,i,v) AS(SELECT k,0,v FROM dt_normal UNION ALL
 SELECT k,i+1,replace(v,char(json_extract('${JSON.stringify(whitespace)}','$['||i||']')),'') FROM dt_compacting WHERE i<${whitespace.length}),
 dt_result AS MATERIALIZED(SELECT k id,CASE ${endings.map(s=>`WHEN substr(v,-${s.length})='${s}' THEN substr(v,1,length(v)-${s.length})`).join(' ')} ELSE v END value FROM dt_compacting WHERE i=${whitespace.length})`.replaceAll(/\bdt_/g,prefix+'_');
};

/** A single relational pipeline keeps all descriptions inside the database.
 * sources is application-authored SQL selecting a unique nonnegative integer id,
 * value, aliases (JSON), left_clipped and right_clipped. Filter candidate scope
 * before this stage. Consume dt_result in the same WITH RECURSIVE statement;
 * do not correlate a scalar copy of this pipeline under every outer row.
 */
export const postgresDiscoveryTextCtes=(sources,{prefix='dt',mode='all'}={})=>{
 if(!/^[a-z][a-z0-9_]*$/.test(prefix)||!['all','mentions','excerpt'].includes(mode))throw Error('Invalid discovery SQL stage');
 return `
 dt_rows(g,v,source_length,aliases,l,r) AS MATERIALIZED(SELECT id,substr(coalesce(value,''),1,5000),length(substr(coalesce(value,''),1,5001)),aliases,left_clipped,right_clipped FROM(${sources})),
 dt_positions(g,n) AS(SELECT g,1 FROM dt_rows WHERE length(v)>0 UNION ALL SELECT p.g,n+192 FROM dt_positions p JOIN dt_rows r ON r.g=p.g WHERE n+192<=length(v)),
 dt_sources(k,g,v,l,r,long) AS MATERIALIZED(${mode==='excerpt'?'':"SELECT g*32,g,v,l,r,source_length>5000 FROM dt_rows"}${mode==='all'?' UNION ALL ':''}${mode==='mentions'?'':"SELECT p.g*32+1+CAST((n-1)/192 AS INTEGER),p.g,substr(v,n,384),n>1,min(n+383,length(v))<source_length,0 FROM dt_positions p JOIN dt_rows r ON r.g=p.g"}),
 dt_input_keys(k,v) AS MATERIALIZED(SELECT k,v FROM dt_sources UNION ALL
 SELECT -(r.g*8+CAST(a.key AS INTEGER)+1),a.value FROM dt_rows r,json_each(r.aliases) a WHERE CAST(a.key AS INTEGER)<8 AND length(a.value) BETWEEN 2 AND 40),
 dt_inputs(k,v) AS MATERIALIZED(SELECT min(k),v FROM dt_input_keys GROUP BY v COLLATE BINARY),
 ${normalization(true)},
 dt_compacting(k,i,v,original) AS(SELECT k,0,v,v FROM dt_normal UNION ALL
 SELECT k,i+1,replace(v,char(json_extract('${JSON.stringify(whitespace)}','$['||i||']')),''),original FROM dt_compacting WHERE i<${whitespace.length}),
 dt_compact_values AS MATERIALIZED(SELECT k,original normalized,v compact FROM dt_compacting WHERE i=${whitespace.length}),
 dt_compact AS MATERIALIZED(SELECT r.k,n.normalized,n.compact FROM dt_input_keys r JOIN dt_inputs i ON i.v IS r.v JOIN dt_compact_values n ON n.k=i.k),
 dt_needles AS MATERIALIZED(SELECT CAST((-k-1)/8 AS INTEGER) g,compact needle,compact NOT GLOB '*[^a-z0-9_]*' ascii_word FROM dt_compact WHERE k<0 AND length(compact)>=2),
 dt_hits(k,text,needle,l,r,long,ascii_word,position) AS(
 SELECT n.k,n.normalized,a.needle,s.l,s.r,s.long,a.ascii_word,CASE WHEN a.ascii_word THEN instr(n.normalized,a.needle) ELSE instr(n.compact,a.needle) END
 FROM dt_compact n JOIN dt_sources s ON s.k=n.k JOIN dt_needles a ON a.g=s.g WHERE n.k>=0
 UNION ALL SELECT k,text,needle,l,r,long,ascii_word,CASE WHEN instr(substr(text,position+1),needle)>0 THEN position+instr(substr(text,position+1),needle) ELSE 0 END
 FROM dt_hits WHERE ascii_word AND position>0),
 dt_matches AS MATERIALIZED(SELECT DISTINCT k FROM dt_hits WHERE position>0 AND(NOT ascii_word OR
 (CASE WHEN position=1 THEN NOT coalesce(l,0) ELSE substr(text,position-1,1) NOT GLOB '[a-z0-9_]' END)
 AND(CASE WHEN position+length(needle)>length(text) THEN NOT coalesce(r,0) AND NOT long ELSE substr(text,position+length(needle),1) NOT GLOB '[a-z0-9_]' END))),
 dt_matched AS(SELECT s.g,min(s.k) k FROM dt_sources s JOIN dt_matches m ON m.k=s.k WHERE s.k%32<>0 GROUP BY s.g),
 dt_result AS(SELECT r.g id,EXISTS(SELECT 1 FROM dt_matches WHERE k=r.g*32) mentioned,
 CASE WHEN s.k IS NOT NULL THEN json_object('description',s.v,'descriptionEdges',json_object('leftClipped',json(CASE WHEN s.l THEN 'true' ELSE 'false' END),'rightClipped',json(CASE WHEN s.r THEN 'true' ELSE 'false' END)))
 ELSE json_object('description','','descriptionEdges',json_object('leftClipped',json('false'),'rightClipped',json(CASE WHEN r.source_length>0 THEN 'true' ELSE 'false' END))) END excerpt
 FROM dt_rows r LEFT JOIN dt_matched m ON m.g=r.g LEFT JOIN dt_sources s ON s.k=m.k)`.replaceAll(/\bdt_/g,prefix+'_');
};

export const postgresDiscoveryTextQuery=(sources,options={})=>`WITH RECURSIVE ${postgresDiscoveryTextCtes(sources,options)} SELECT id,mentioned,excerpt FROM ${options.prefix??'dt'}_result ORDER BY id`;
