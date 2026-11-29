import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SEARCH_FIELDS, nativeSearchBuildSql } from '../../apps/web/lib/search/native-index-maintenance.mjs';
const source = readFileSync(new URL('../../packages/db/src/d1/postgres-text-profile.ts', import.meta.url), 'utf8'), pairs = name => Array.from(source.split('export const ' + name)[1].split('];')[0].matchAll(/\[(\d+),(\d+)\]/g), m => [Number(m[1]), Number(m[2])]);
const lower = pairs('POSTGRES_LOWER_PAIRS'), words = pairs('POSTGRES_WORD_RANGES'), profile = JSON.parse(source.match(/Object\.freeze\((\{[\s\S]*?\})\)/)[1]);
if (createHash('sha256').update(JSON.stringify({ words, lower })).digest('hex') !== profile.sha256)
    throw Error('Search text profile drift');
export const searchSchemaStatements = [];
const add = (id, sql) => searchSchemaStatements.push({ id: 'search-' + id, sql });
add('document', 'CREATE TABLE app_search_document(id INTEGER PRIMARY KEY,kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 8),source_id TEXT NOT NULL,ordinal INTEGER NOT NULL,folded TEXT NOT NULL,trigram_count INTEGER NOT NULL CHECK(trigram_count BETWEEN 0 AND 65537),UNIQUE(kind,source_id,ordinal)) STRICT');
add('posting', "CREATE VIRTUAL TABLE app_search_posting USING fts5(literals,trigrams,tokenize='ascii')");
add('frequency', "CREATE VIRTUAL TABLE app_search_frequency USING fts5vocab(app_search_posting,'col')");
add('instances', "CREATE VIRTUAL TABLE app_search_instances USING fts5vocab(app_search_posting,'instance')");
add('lengths', 'CREATE TABLE app_search_lengths(kind INTEGER NOT NULL,trigram_count INTEGER NOT NULL,n INTEGER NOT NULL,PRIMARY KEY(kind,trigram_count)) STRICT');
add('build', 'CREATE TABLE app_search_build(ordinal INTEGER PRIMARY KEY,folded TEXT NOT NULL,literals TEXT NOT NULL,hashes TEXT NOT NULL) STRICT');
add('word-range', 'CREATE TABLE app_search_word_range(first INTEGER PRIMARY KEY,last INTEGER NOT NULL) STRICT');
add('crc', 'CREATE TABLE app_search_crc(code INTEGER PRIMARY KEY,value INTEGER NOT NULL) STRICT');
for (let i = 0; i < words.length; i += 200)
    add('word-seed-' + i, 'INSERT INTO app_search_word_range VALUES' + words.slice(i, i + 200).map(v => '(' + v.join(',') + ')').join(','));
const crc = Array.from({ length: 256 }, (_, i) => { let v = i; for (let k = 0; k < 8; k++)
    v = v & 1 ? v >>> 1 ^ 3988292384 : v >>> 1; return [i, v >>> 0]; });
add('crc-seed', 'INSERT INTO app_search_crc VALUES' + crc.map(v => '(' + v.join(',') + ')').join(','));
for (const table of ['app_search_word_range', 'app_search_crc'])
    for (const op of ['INSERT', 'UPDATE', 'DELETE'])
        add(table + op, `CREATE TRIGGER ${table}_immutable_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'immutable search text profile');END`);
add('document-added', 'CREATE TRIGGER app_search_document_added AFTER INSERT ON app_search_document BEGIN INSERT INTO app_search_lengths VALUES(NEW.kind,NEW.trigram_count,1)ON CONFLICT(kind,trigram_count)DO UPDATE SET n=n+1;END');
add('document-removed', 'CREATE TRIGGER app_search_document_removed AFTER DELETE ON app_search_document BEGIN DELETE FROM app_search_posting WHERE rowid=OLD.id;UPDATE app_search_lengths SET n=n-1 WHERE kind=OLD.kind AND trigram_count=OLD.trigram_count;DELETE FROM app_search_lengths WHERE kind=OLD.kind AND trigram_count=OLD.trigram_count AND n=0;END');
for (const f of SEARCH_FIELDS) {
    const inputs = f.array ? `SELECT CAST(key AS INTEGER)k,value v FROM json_each(NEW.${f.column})WHERE type='text'` : `SELECT 0 k,NEW.${f.column} AS v WHERE NEW.${f.column} IS NOT NULL`;
    const guard = `SELECT CASE WHEN EXISTS(SELECT 1 FROM app_search_build) OR NOT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id='${profile.id}') OR EXISTS(SELECT 1 FROM(${inputs})WHERE length(CAST(v AS BLOB))>65536 OR instr(v,char(0))>0) OR(SELECT coalesce(sum(length(CAST(v AS BLOB))),0)>65536 OR count(*)>1000 FROM(${inputs})) THEN RAISE(ABORT,'search source text/profile bound') END;`;
    const remove = `DELETE FROM app_search_document WHERE kind=${f.kind} AND source_id=OLD.${f.key};`;
    const build = `${guard} INSERT INTO app_search_build ${nativeSearchBuildSql(inputs, { single: !f.array })};
 INSERT INTO app_search_document(kind,source_id,ordinal,folded,trigram_count)SELECT ${f.kind},NEW.${f.key},ordinal,folded,json_array_length(hashes)FROM app_search_build;
 INSERT INTO app_search_posting(rowid,literals,trigrams)SELECT d.id,CASE WHEN b.literals='' THEN '' ELSE 'k${f.kind}'||replace(b.literals,' ',' k${f.kind}')END,CASE WHEN b.hashes='[]' THEN '' ELSE 'k${f.kind}t'||json_array_length(b.hashes)||'x'||replace(substr(b.hashes,3,length(b.hashes)-4),'","',' k${f.kind}t'||json_array_length(b.hashes)||'x')END FROM app_search_build b JOIN app_search_document d ON d.kind=${f.kind} AND d.source_id=NEW.${f.key} AND d.ordinal=b.ordinal;
 DELETE FROM app_search_build;`;
    add(f.kind + '-insert', `CREATE TRIGGER app_search_${f.kind}_insert AFTER INSERT ON public__${f.table} BEGIN ${build} END`);
    add(f.kind + '-update', `CREATE TRIGGER app_search_${f.kind}_update AFTER UPDATE OF ${f.column},${f.key} ON public__${f.table} WHEN OLD.${f.column} IS NOT NEW.${f.column} OR OLD.${f.key} IS NOT NEW.${f.key} BEGIN ${remove}${build} END`);
    add(f.kind + '-delete', `CREATE TRIGGER app_search_${f.kind}_delete AFTER DELETE ON public__${f.table} BEGIN ${remove} END`);
}
