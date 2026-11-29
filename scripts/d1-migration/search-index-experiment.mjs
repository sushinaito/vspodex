/** Local design experiment only. No schema/runtime/transfer integration. */
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createPostgresTrigramMatcher} from '../../packages/db/src/d1/postgres-trigram-core.mjs';
const source=readFileSync(new URL('../../packages/db/src/d1/postgres-text-profile.ts',import.meta.url),'utf8');
const pairs=name=>Array.from(source.split('export const '+name)[1].split('];')[0].matchAll(/\[(\d+),(\d+)\]/g),m=>[Number(m[1]),Number(m[2])]);
const lower=pairs('POSTGRES_LOWER_PAIRS'),words=pairs('POSTGRES_WORD_RANGES'),profile=JSON.parse(source.match(/Object\.freeze\((\{[\s\S]*?\})\)/)[1]);
if(createHash('sha256').update(JSON.stringify({words,lower})).digest('hex')!==profile.sha256)throw Error('Search profile drift');
const {postgresLower,postgresTrigrams}=createPostgresTrigramMatcher(lower,words);
const gram=(chars,w)=>'l'+w+Buffer.from(chars.join('')).toString('hex');
function literalGrams(value,widths){const chars=Array.from(value),out=new Set();for(const w of widths)for(let i=0;i<=chars.length-w;i++)out.add(gram(chars.slice(i,i+w),w));return [...out].sort();}
export function prepareSearchIndexDocument(id,title,widths=[3]){
 if(!Number.isSafeInteger(id)||id<1)throw Error('Invalid experiment ID');
 if(!Array.isArray(widths)||widths.some(w=>![1,2,3].includes(w)))throw Error('Invalid gram widths');
 const folded=postgresLower(title),literal=literalGrams(folded,widths),trigrams=postgresTrigrams(title).map(t=>'t'+t);
 return {id,title,folded,literal,trigrams,raw:literal.join(' '),hashed:trigrams.join(' '),count:trigrams.length};
}
export function searchExperimentSchema(mode){
 const statements=['CREATE TABLE doc(id INTEGER PRIMARY KEY,title TEXT NOT NULL,folded TEXT NOT NULL,count INTEGER NOT NULL) STRICT'];
 if(mode==='btree')statements.push('CREATE TABLE posting(token TEXT NOT NULL,id INTEGER NOT NULL REFERENCES doc(id) ON DELETE CASCADE,PRIMARY KEY(token,id)) STRICT','CREATE INDEX posting_doc ON posting(id,token)','CREATE TABLE frequency(token TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT',"CREATE TRIGGER posting_added AFTER INSERT ON posting BEGIN INSERT INTO frequency(token,n)VALUES(NEW.token,1)ON CONFLICT(token)DO UPDATE SET n=n+1;END","CREATE TRIGGER posting_removed AFTER DELETE ON posting BEGIN UPDATE frequency SET n=n-1 WHERE token=OLD.token;DELETE FROM frequency WHERE token=OLD.token AND n=0;END");
 else if(mode==='fts')statements.push("CREATE VIRTUAL TABLE posting USING fts5(literals,trigrams,tokenize='ascii')","CREATE VIRTUAL TABLE frequency USING fts5vocab(posting,'col')","CREATE VIRTUAL TABLE instances USING fts5vocab(posting,'instance')");else throw Error('Unknown mode');
 return statements;
}
export async function writeSearchExperiment(db,mode,docs){
 if(!Array.isArray(docs)||docs.length>1000)throw Error('Experiment document bound');
 const payload=JSON.stringify(docs);if(Buffer.byteLength(payload)>2097152)throw Error('Experiment command bound');
 const statements=[db.prepare('DELETE FROM posting WHERE '+(mode==='fts'?'rowid':'id')+" IN(SELECT json_extract(value,'$.id')FROM json_each(?))").bind(payload),db.prepare("INSERT INTO doc(id,title,folded,count)SELECT json_extract(value,'$.id'),json_extract(value,'$.title'),json_extract(value,'$.folded'),json_extract(value,'$.count')FROM json_each(?)WHERE 1 ON CONFLICT(id)DO UPDATE SET title=excluded.title,folded=excluded.folded,count=excluded.count").bind(payload)];
 if(mode==='btree')statements.push(db.prepare("INSERT INTO posting(token,id)SELECT t.value,json_extract(d.value,'$.id')FROM json_each(?)d JOIN json_each(d.value,'$.literal')t UNION ALL SELECT t.value,json_extract(d.value,'$.id')FROM json_each(?)d JOIN json_each(d.value,'$.trigrams')t").bind(payload,payload));
 else statements.push(db.prepare("INSERT INTO posting(rowid,literals,trigrams)SELECT json_extract(value,'$.id'),json_extract(value,'$.raw'),json_extract(value,'$.hashed')FROM json_each(?)").bind(payload));
 const start=performance.now(),receipts=await db.batch(statements);return {ms:performance.now()-start,reads:receipts.reduce((s,r)=>s+r.meta.rows_read,0),writes:receipts.reduce((s,r)=>s+r.meta.rows_written,0),size:receipts.at(-1).meta.size_after,requestBytes:Buffer.byteLength(payload)};
}
/** Optimistic indexed candidate experiment: ranking/page readers are not ported. */
export async function probeSearchExperiment(db,mode,q,{widths=[3],budget=20000,literalBudget=budget}={}){
 if(![budget,literalBudget].every(n=>Number.isSafeInteger(n)&&n>=1&&n<=1000000))throw Error('Experiment budget');
 const folded=postgresLower(q),chars=Array.from(folded),w=Math.min(3,chars.length),literal=widths.includes(w)?literalGrams(folded,[w]):[],trigrams=postgresTrigrams(q).map(t=>'t'+t);
 const frequency=mode==='btree'?'f.n':'f.doc',freqJoin=mode!=='btree'?" AND f.col='literals'":'';
 const literalPosting=mode==='btree'?'SELECT p.id FROM chosen c CROSS JOIN posting p ON p.token=c.token':'SELECT p.doc AS id FROM chosen c CROSS JOIN instances p ON p.term=c.token AND p.col=\'literals\'';
 const trigramPosting=mode==='fts-count'?"SELECT p.doc AS id FROM lengths n CROSS JOIN json_each(?2)q CROSS JOIN instances p ON p.term='t'||n.count||'x'||substr(q.value,2) AND p.col='trigrams' WHERE 10*n.count>=3*?5-1 AND 3*n.count<=10*?5+1":mode==='btree'?'SELECT p.id FROM json_each(?2)q CROSS JOIN posting p ON p.token=q.value':'SELECT p.doc AS id FROM json_each(?2)q CROSS JOIN instances p ON p.term=q.value AND p.col=\'trigrams\'';
 const sql=`WITH chosen AS MATERIALIZED(SELECT q.value token FROM json_each(?1)q LEFT JOIN frequency f ON f.${mode==='btree'?'token':'term'}=q.value${freqJoin} ORDER BY coalesce(${frequency},0),q.value LIMIT 1),
 literal_postings AS MATERIALIZED(${literal.length?literalPosting:'SELECT id FROM doc'} LIMIT ?8),
 trigram_postings AS MATERIALIZED(${trigramPosting} LIMIT ?3),
 usage AS MATERIALIZED(SELECT(SELECT count(*)FROM literal_postings)literal_visited,(SELECT count(*)FROM trigram_postings)trigram_visited),
 shared AS MATERIALIZED(SELECT p.id,count(*)c FROM trigram_postings p WHERE(SELECT literal_visited<=?9 AND trigram_visited<=?4 FROM usage) GROUP BY p.id),
 ratios AS MATERIALIZED(SELECT s.id,c,?5+d.count-c denominator FROM shared s CROSS JOIN doc d ON d.id=s.id WHERE 4*c>=?5+d.count-c),
 scaled AS MATERIALIZED(SELECT *,CASE WHEN 2*c<denominator THEN 33554432 ELSE 16777216 END scale FROM ratios WHERE denominator>0),
 rounding AS MATERIALIZED(SELECT *,CAST(c*scale/denominator AS INTEGER)quotient,(c*scale)%denominator remainder FROM scaled),
 scores AS MATERIALIZED(SELECT id,(quotient+CASE WHEN 2*remainder>denominator OR(2*remainder=denominator AND quotient%2=1)THEN 1 ELSE 0 END)/CAST(scale AS REAL)score FROM rounding),
 matched AS MATERIALIZED(SELECT d.id FROM literal_postings p CROSS JOIN doc d ON d.id=p.id WHERE instr(d.folded,?6)>0 AND(SELECT literal_visited<=?9 AND trigram_visited<=?4 FROM usage) UNION SELECT id FROM scores WHERE score>=?7),
 payload AS(SELECT json_group_array(id)ids FROM(SELECT id FROM matched ORDER BY id))SELECT * FROM usage CROSS JOIN payload`;
 const start=performance.now(),receipt=await db.prepare(sql).bind(JSON.stringify(literal),JSON.stringify(trigrams),budget+1,budget,trigrams.length,folded,Math.fround(0.3),literalBudget+1,literalBudget).all();const row=receipt.results[0],overflow=row.literal_visited>literalBudget||row.trigram_visited>budget;
 return {overflow,ids:JSON.parse(row.ids),literalVisited:row.literal_visited,trigramVisited:row.trigram_visited,reads:receipt.meta.rows_read,writes:receipt.meta.rows_written,bytes:Buffer.byteLength(JSON.stringify(receipt.results)),ms:performance.now()-start,sqlMs:receipt.meta.duration};
}

/** Experimental all-writer maintenance: SQL source triggers only, no caller tokens. */
export function searchSqlMaintenanceSchema(){
 const result=[...searchExperimentSchema('fts'),'CREATE TABLE source(id INTEGER PRIMARY KEY,title TEXT NOT NULL) STRICT','CREATE TABLE lower_map(scalar INTEGER PRIMARY KEY,mapped TEXT NOT NULL) STRICT','CREATE TABLE word_range(first INTEGER PRIMARY KEY,last INTEGER NOT NULL) STRICT','CREATE TABLE crc_table(code INTEGER PRIMARY KEY,value INTEGER NOT NULL) STRICT','CREATE TABLE lengths(count INTEGER PRIMARY KEY,n INTEGER NOT NULL) STRICT','CREATE TABLE build(id INTEGER PRIMARY KEY CHECK(id=1),folded TEXT NOT NULL,literals TEXT NOT NULL,hashes TEXT NOT NULL) STRICT'];
 for(let i=0;i<lower.length;i+=200)result.push('INSERT INTO lower_map VALUES'+lower.slice(i,i+200).map(([a,b])=>'('+a+',char('+b+'))').join(','));
 for(let i=0;i<words.length;i+=200)result.push('INSERT INTO word_range VALUES'+words.slice(i,i+200).map(v=>'('+v.join(',')+')').join(','));
 const crc=Array.from({length:256},(_,i)=>{let v=i;for(let k=0;k<8;k++)v=v&1?v>>>1^3988292384:v>>>1;return[i,v>>>0];});result.push('INSERT INTO crc_table VALUES'+crc.map(v=>'('+v.join(',')+')').join(','));
 for(const table of ['lower_map','word_range','crc_table'])for(const op of ['INSERT','UPDATE','DELETE'])result.push(`CREATE TRIGGER ${table}_immutable_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'immutable search text profile');END`);
 const byte="((instr('0123456789ABCDEF',substr(c.h,c.pos,1))-1)*16+instr('0123456789ABCDEF',substr(c.h,c.pos+1,1))-1)",head='(c.value>>24)',shift='((c.value<<8)&4294967295)',xor=(a,b)=>`((${a}|${b})-(${a}&${b}))`;
 const build=`INSERT INTO build(id,folded,literals,hashes)
 WITH RECURSIVE positions(i,c)AS(SELECT 1,substr(NEW.title,1,1)WHERE length(NEW.title)>0 UNION ALL SELECT i+1,substr(NEW.title,i+1,1)FROM positions WHERE i<length(NEW.title)),
 chars AS MATERIALIZED(SELECT i,c,coalesce((SELECT mapped FROM lower_map WHERE scalar=unicode(c)),c)fold,coalesce((SELECT last>=unicode(c)FROM word_range WHERE first<=unicode(c)ORDER BY first DESC LIMIT 1),0)word FROM positions),
 marked AS MATERIALIZED(SELECT *,sum(1-word)OVER(ORDER BY i)g FROM chars),
 words AS MATERIALIZED(SELECT group_concat(fold,'')w FROM(SELECT * FROM marked WHERE word=1 ORDER BY i)GROUP BY g),
 grams AS MATERIALIZED(SELECT DISTINCT substr('  '||w||' ',i,3)t FROM words CROSS JOIN(SELECT i FROM positions UNION ALL SELECT length(NEW.title)+1)i WHERE i<=length(w)+1),
 crc(t,h,pos,value)AS(SELECT t,hex(t),1,4294967295 FROM grams WHERE length(CAST(t AS BLOB))<>3 UNION ALL SELECT c.t,c.h,c.pos+2,${xor(shift,'x.value')} FROM crc c JOIN crc_table x ON x.code=${xor(head,byte)} WHERE c.pos<=length(c.h)),
 hashes AS MATERIALIZED(SELECT lower(hex(t))token FROM grams WHERE length(CAST(t AS BLOB))=3 UNION SELECT printf('%02x%02x%02x',(4294967295-value)&255,((4294967295-value)>>8)&255,((4294967295-value)>>16)&255)FROM crc WHERE pos>length(h)),
 folded AS MATERIALIZED(SELECT coalesce(group_concat(fold,''),'')v FROM(SELECT fold FROM chars ORDER BY i)),
 literal AS MATERIALIZED(SELECT DISTINCT 'l3'||lower(hex(substr(v,i,3)))token FROM folded CROSS JOIN positions WHERE i<=length(v)-2)
 SELECT 1,(SELECT v FROM folded),coalesce((SELECT group_concat(token,' ')FROM(SELECT token FROM literal ORDER BY token)),''),(SELECT json_group_array(token)FROM(SELECT token FROM hashes ORDER BY token));`;
 const deleteOld='DELETE FROM posting WHERE rowid=OLD.id;DELETE FROM doc WHERE id=OLD.id;';
 const publish=`INSERT INTO doc(id,title,folded,count)SELECT NEW.id,NEW.title,folded,json_array_length(hashes)FROM build;
 INSERT INTO posting(rowid,literals,trigrams)SELECT NEW.id,literals,coalesce((SELECT group_concat('t'||json_array_length(b.hashes)||'x'||value,' ')FROM json_each(b.hashes)),'')FROM build b;
 DELETE FROM build;`;
 for(const op of ['INSERT','UPDATE'])result.push(`CREATE TRIGGER source_bound_${op} BEFORE ${op} ON source WHEN length(CAST(NEW.title AS BLOB))>65536 OR instr(NEW.title,char(0))>0 BEGIN SELECT RAISE(ABORT,'search title bound');END`);
 result.push("CREATE TRIGGER doc_added AFTER INSERT ON doc BEGIN INSERT INTO lengths(count,n)VALUES(NEW.count,1)ON CONFLICT(count)DO UPDATE SET n=n+1;END","CREATE TRIGGER doc_removed AFTER DELETE ON doc BEGIN UPDATE lengths SET n=n-1 WHERE count=OLD.count;DELETE FROM lengths WHERE count=OLD.count AND n=0;END",`CREATE TRIGGER source_added AFTER INSERT ON source BEGIN ${build}${publish} END`,`CREATE TRIGGER source_changed AFTER UPDATE OF title,id ON source WHEN OLD.title IS NOT NEW.title OR OLD.id<>NEW.id BEGIN ${deleteOld}${build}${publish} END`,`CREATE TRIGGER source_removed AFTER DELETE ON source BEGIN ${deleteOld} END`);
 return result;
}
