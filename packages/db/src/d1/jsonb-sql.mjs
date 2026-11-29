// Expressions for JSON imported from PostgreSQL jsonb or produced by the native
// value codec (unique object keys). Keep numeric tokens as text throughout.
const numberParts = token => `WITH token(t) AS(SELECT lower(${token})),parts(t,m,e) AS(
 SELECT t,CASE WHEN instr(t,'e')>0 THEN substr(t,1,instr(t,'e')-1) ELSE t END,
 CASE WHEN instr(t,'e')>0 THEN CAST(substr(t,instr(t,'e')+1) AS INTEGER) ELSE 0 END FROM token),
 unsigned(t,m,e) AS(SELECT t,ltrim(m,'-'),e FROM parts),digits(t,d,p,e) AS(
 SELECT t,replace(m,'.',''),CASE WHEN instr(m,'.')>0 THEN instr(m,'.')-1 ELSE length(m) END,e FROM unsigned)`;
const numericBytes = token => `(${numberParts(token)} SELECT
 CASE WHEN substr(t,1,1)='-' AND ltrim(d,'0')<>'' THEN 1 ELSE 0 END+
 CASE WHEN ltrim(d,'0')='' THEN 1 ELSE max(1,p+e-(length(d)-length(ltrim(d,'0')))) END+
 CASE WHEN length(d)-p-e>0 THEN 1+length(d)-p-e ELSE 0 END FROM digits)`;
const numericIdentity = token => `(${numberParts(token)} SELECT CASE WHEN ltrim(d,'0')='' THEN '0' ELSE
 CASE WHEN substr(t,1,1)='-' THEN '-' ELSE '' END||ltrim(rtrim(d,'0'),'0')||'e'||(e+p-length(rtrim(d,'0'))) END FROM digits)`;

/** Exact jsonb::text UTF-8 bytes, including numeric scale and separator spaces.
 * Count separators from parent groups in one tree scan, not a scan per node. */
export const jsonbCanonicalBytes = value => `(WITH doc(v) AS(SELECT ${value}) SELECT
 sum(CASE j.type WHEN 'object' THEN 2 WHEN 'array' THEN 2 WHEN 'text' THEN length(CAST(json_quote(j.atom) AS BLOB))
 WHEN 'null' THEN 4 WHEN 'true' THEN 4 WHEN 'false' THEN 5 ELSE ${numericBytes('(doc.v -> j.fullkey)')} END
 +CASE WHEN j.parent IS NOT NULL AND typeof(j.key)='text' THEN length(CAST(json_quote(j.key) AS BLOB))+2 ELSE 0 END)
 +2*(count(*)-1-count(DISTINCT j.parent)) FROM doc,json_tree(doc.v) j)`;

/** JSONB semantic equality: object order/number scale ignored, array positions,
 * decoded strings and value types retained. Neither IEEE754 nor JS parses old
 * audit numbers. Each normalized tree is materialized once before one grouped comparison. */
export const jsonbEqual = (left,right) => `(WITH docs(side,doc) AS(SELECT 0,${left} UNION ALL SELECT 1,${right}),
 nodes AS MATERIALIZED(SELECT side,j.fullkey,CASE WHEN j.type IN('integer','real') THEN 'number' ELSE j.type END kind,
 CASE WHEN j.type IN('integer','real') THEN ${numericIdentity('(docs.doc -> j.fullkey)')} WHEN j.type='text' THEN j.atom ELSE NULL END value
 FROM docs,json_tree(docs.doc) j)
 SELECT NOT EXISTS(SELECT 1 FROM nodes GROUP BY fullkey,kind,value HAVING count(DISTINCT side)<>2))`;
