// PostgreSQL 17 uncompressed jsonb datum size, for canonical native/import JSON.
// This is distinct from jsonb::text bytes and from a compressed stored datum.
// References: PostgreSQL REL_17_STABLE jsonb_util.c convertJsonb{Array,Object,Scalar}
// and numeric.c NumericShort/NumericLong (https://github.com/postgres/postgres).
const floor4=expr=>`(CASE WHEN (${expr})<0 THEN ((${expr})-3)/4 ELSE (${expr})/4 END)`;
const numericStorage=token=>`(WITH token(t) AS(SELECT lower(${token})),
 parts(m,e) AS(SELECT CASE WHEN instr(t,'e') THEN substr(t,1,instr(t,'e')-1) ELSE t END,CASE WHEN instr(t,'e') THEN CAST(substr(t,instr(t,'e')+1) AS INTEGER) ELSE 0 END FROM token),
 unsigned(m,e) AS(SELECT ltrim(m,'-'),e FROM parts),
 digits(d,p,e) AS(SELECT replace(m,'.',''),CASE WHEN instr(m,'.') THEN instr(m,'.')-1 ELSE length(m) END,e FROM unsigned),
 bounds(w,last,scale,zero) AS(SELECT CASE WHEN ltrim(d,'0')='' THEN 0 ELSE ${floor4("p+e-(length(d)-length(ltrim(d,'0')))-1")} END,${floor4("p+e-length(rtrim(d,'0'))")},max(0,length(d)-p-e),ltrim(d,'0')='' FROM digits)
 SELECT CASE WHEN scale<=63 AND w BETWEEN -64 AND 63 THEN 6 ELSE 8 END+CASE WHEN zero THEN 0 ELSE 2*(w-last+1) END FROM bounds)`;

/** Four-byte varlena, container headers/JEntries, UTF-8 payloads, aligned
 * numerics/containers and exact base-10000 digits. No IEEE754 conversion.
 * Require the existing source/native wire contract: unique object keys ordered
 * by UTF-8 byte length then binary bytes (PostgreSQL text / encodeJsonb).
 * Each container's JEntries contribute multiples of four, so account for them
 * separately. Emit key bytes immediately before the first object value, then
 * sum alignment blocks in tree order. No recursive join or DB scratch writes.
 * This computes a rebuilt datum, never PostgreSQL TOAST/compressed storage. */
export const jsonbStorageBytes=value=>`(WITH
 doc(v) AS(SELECT ${value}),
 nodes AS MATERIALIZED(SELECT j.id,j.parent,j.key,j.type,j.atom,j.fullkey FROM doc,json_tree(doc.v) j),
 siblings AS MATERIALIZED(SELECT j.*,row_number() OVER(PARTITION BY parent ORDER BY id) ordinal,
 sum(CASE WHEN typeof(key)='text' THEN length(CAST(key AS BLOB)) ELSE 0 END) OVER(PARTITION BY parent) key_bytes,
 lag(CAST(key AS BLOB)) OVER(PARTITION BY parent ORDER BY id) prior_key,
 lag(length(CAST(key AS BLOB))) OVER(PARTITION BY parent ORDER BY id) prior_length FROM nodes j),
 tokens AS MATERIALIZED(SELECT id*2 seq,0 aligned,CASE WHEN ordinal=1 AND typeof(key)='text' THEN key_bytes ELSE 0 END bytes FROM siblings UNION ALL
 SELECT j.id*2+1,j.type IN('array','object','integer','real'),CASE j.type WHEN 'array' THEN 4 WHEN 'object' THEN 4
 WHEN 'text' THEN length(CAST(j.atom AS BLOB)) WHEN 'integer' THEN ${numericStorage('(doc.v -> j.fullkey)')} WHEN 'real' THEN ${numericStorage('(doc.v -> j.fullkey)')} ELSE 0 END FROM nodes j CROSS JOIN doc),
 blocks AS(SELECT bytes,sum(aligned) OVER(ORDER BY seq ROWS UNBOUNDED PRECEDING) block FROM tokens),
 totals AS(SELECT block,sum(bytes) bytes FROM blocks GROUP BY block),
 padded AS(SELECT bytes,CASE WHEN lead(block) OVER(ORDER BY block) IS NOT NULL THEN (4-bytes%4)%4 ELSE 0 END padding FROM totals)
 SELECT CASE WHEN EXISTS(SELECT 1 FROM siblings WHERE typeof(key)='text' AND
 (prior_length>length(CAST(key AS BLOB)) OR (prior_length=length(CAST(key AS BLOB)) AND prior_key>=CAST(key AS BLOB)))) THEN NULL ELSE
 (SELECT CASE WHEN json_type(v) IN('array','object') THEN 4 ELSE 12 END FROM doc)+
 (SELECT coalesce(sum(CASE WHEN parent IS NULL THEN 0 WHEN typeof(key)='text' THEN 8 ELSE 4 END),0) FROM nodes)+sum(bytes+padding) END FROM padded)`;
