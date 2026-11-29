/** Read-only derived search proof for explicitly supplied manifest rows. */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SEARCH_FIELDS } from '../../apps/web/lib/search/native-index-maintenance.mjs';
import { createPostgresTrigramMatcher } from '../../packages/db/src/d1/postgres-trigram-core.mjs';
const source = readFileSync(new URL('../../packages/db/src/d1/postgres-text-profile.ts', import.meta.url), 'utf8');
const pairs = name => Array.from(source.split('export const ' + name)[1].split('];')[0].matchAll(/\[(\d+),(\d+)\]/g), m => [Number(m[1]), Number(m[2])]);
const lower = pairs('POSTGRES_LOWER_PAIRS'), words = pairs('POSTGRES_WORD_RANGES'), profile = JSON.parse(source.match(/Object\.freeze\((\{[\s\S]*?\})\)/)[1]);
if (createHash('sha256').update(JSON.stringify({ words, lower })).digest('hex') !== profile.sha256)
    throw Error('Search text profile drift');
const { postgresLower, postgresTrigrams } = createPostgresTrigramMatcher(lower, words);
export function prepareApplicationSearchVerification(tableName, rows) {
    const fields = SEARCH_FIELDS.filter(f => f.table === tableName.replace(/^public\./, ''));
    if (!fields.length || !Array.isArray(rows) || rows.length > 1000)
        throw Error('Invalid application search verification page');
    const entries = [], seen = new Set(), counts = new Map();
    let documents = 0, literalTokens = 0, trigramTokens = 0;
    for (const row of rows)
        for (const f of fields) {
            const id = row[f.key];
            if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) || seen.has(f.kind + ':' + id))
                throw Error('Invalid/duplicate source search key');
            seen.add(f.kind + ':' + id);
            const value = row[f.column];
            if (value === undefined || value !== null && f.array && !Array.isArray(value) || value !== null && !f.array && typeof value !== 'string')
                throw Error('Missing/invalid source search field');
            const values = f.array ? (value ?? []) : [value], docs = [];
            let bytes = 0;
            if (values.length > 1000)
                throw Error('Search source cardinality bound');
            for (const [ordinal, v] of values.entries()) {
                if (v === null)
                    continue;
                if (typeof v !== 'string' || v.includes('\0'))
                    throw Error('Invalid search source text');
                bytes += Buffer.byteLength(v);
                if (bytes > 65536)
                    throw Error('Search source text bound');
                const folded = postgresLower(v), chars = Array.from(folded), literals = [...new Set(chars.slice(2).map((_, i) => 'k' + f.kind + 'l3' + Buffer.from(chars.slice(i, i + 3).join('')).toString('hex')))].sort(), tokens = postgresTrigrams(v), trigrams = tokens.map(t => 'k' + f.kind + 't' + tokens.length + 'x' + t);
                docs.push({ ordinal, folded, n: tokens.length, literals: literals.join(' '), trigrams: trigrams.join(' '), terms: [...literals, ...trigrams] });
                documents++;
                literalTokens += literals.length;
                trigramTokens += tokens.length;
                const key = f.kind + ':' + tokens.length;
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
            entries.push({ kind: f.kind, id, docs });
        }
    const payload = JSON.stringify(entries), sql = `WITH expected AS MATERIALIZED(SELECT json_extract(value,'$.kind')kind,json_extract(value,'$.id')source_id,json_extract(value,'$.docs')docs FROM json_each(?)), docs AS MATERIALIZED(SELECT e.kind,e.source_id,json_extract(j.value,'$.ordinal')ordinal,json_extract(j.value,'$.folded')folded,json_extract(j.value,'$.n')n,json_extract(j.value,'$.literals')literals,json_extract(j.value,'$.trigrams')trigrams,json_extract(j.value,'$.terms')terms FROM expected e CROSS JOIN json_each(e.docs)j)
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM expected e WHERE(SELECT count(*)FROM app_search_document d WHERE d.kind=e.kind AND d.source_id=e.source_id)<>json_array_length(e.docs)) AND NOT EXISTS(SELECT 1 FROM docs e LEFT JOIN app_search_document d ON d.kind=e.kind AND d.source_id=e.source_id AND d.ordinal=e.ordinal LEFT JOIN app_search_posting p ON p.rowid=d.id WHERE d.id IS NULL OR d.folded IS NOT e.folded OR d.trigram_count IS NOT e.n OR p.literals IS NOT e.literals OR p.trigrams IS NOT e.trigrams OR EXISTS(SELECT 1 FROM json_each(e.terms)t WHERE(SELECT count(*)FROM app_search_instances i WHERE i.term=t.value AND i.doc=d.id)<>1)) THEN 1 ELSE 0 END verified`;
    const params = [payload], requestBytes = Buffer.byteLength(JSON.stringify({ sql, params }));
    if (requestBytes > 1048576)
        throw Error('Search verification command exceeds1MiB');
    return { sql, params, documents, literalTokens, trigramTokens, counts: [...counts].map(([key, n]) => { const [kind, trigramCount] = key.split(':').map(Number); return { kind, trigramCount, n }; }), requestBytes };
}
export const applicationSearchTotalsSql = `SELECT(SELECT count(*)FROM app_search_document)documents,(SELECT count(*)FROM app_search_posting)postings,(SELECT coalesce(sum(cnt),0)FROM app_search_frequency WHERE col='literals')literalTokens,(SELECT coalesce(sum(cnt),0)FROM app_search_frequency WHERE col='trigrams')trigramTokens,NOT EXISTS(SELECT 1 FROM app_search_build)clean,(SELECT json_group_array(json_object('kind',kind,'trigramCount',trigram_count,'n',n))FROM(SELECT * FROM app_search_lengths ORDER BY kind,trigram_count))counts`;
/** Expected cardinalities cap each global corruption/extra-row probe. */
export function prepareApplicationSearchTotals(expected) {
    if (!expected || ['documents', 'literalTokens', 'trigramTokens'].some(k => !Number.isSafeInteger(expected[k]) || expected[k] < 0) || !Array.isArray(expected.counts) || expected.counts.length > 100000)
        throw Error('Invalid search totals bounds');
    const seen = new Set();
    let total = 0;
    for (const c of expected.counts) {
        if (!Number.isInteger(c.kind) || c.kind < 1 || c.kind > 8 || !Number.isInteger(c.trigramCount) || c.trigramCount < 0 || c.trigramCount > 65537 || !Number.isSafeInteger(c.n) || c.n < 1 || seen.has(c.kind + ':' + c.trigramCount))
            throw Error('Invalid search census bound');
        seen.add(c.kind + ':' + c.trigramCount);
        total += c.n;
    }
    const terms = expected.literalTokens + expected.trigramTokens;
    if (total !== expected.documents || ![terms + 1, expected.documents + 1].every(Number.isSafeInteger))
        throw Error('Inconsistent search totals bounds');
    const sql = `WITH frequency AS MATERIALIZED(SELECT col,cnt FROM app_search_frequency LIMIT ?2), census AS MATERIALIZED(SELECT kind,trigram_count,n FROM app_search_lengths ORDER BY kind,trigram_count LIMIT ?3), packed AS(SELECT json_group_array(json_object('kind',kind,'trigramCount',trigram_count,'n',n))wire FROM census)
 SELECT(SELECT count(*)FROM(SELECT 1 FROM app_search_document LIMIT ?1))documents,(SELECT count(*)FROM(SELECT 1 FROM app_search_posting LIMIT ?1))postings,(SELECT coalesce(sum(cnt),0)FROM frequency WHERE col='literals')literalTokens,(SELECT coalesce(sum(cnt),0)FROM frequency WHERE col='trigrams')trigramTokens,NOT EXISTS(SELECT 1 FROM app_search_build LIMIT 1)clean,(SELECT CASE WHEN length(CAST(wire AS BLOB))<=2097152 THEN wire END FROM packed)counts`;
    const params = [expected.documents + 1, terms + 1, expected.counts.length + 1], requestBytes = Buffer.byteLength(JSON.stringify({ sql, params }));
    return { sql, params, requestBytes };
}
