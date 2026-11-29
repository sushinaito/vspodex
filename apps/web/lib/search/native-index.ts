import { postgresLower, postgresTrigrams, POSTGRES_TEXT_PROFILE } from '@tsukimi/db/d1';
const encoder = new TextEncoder(), decoder = new TextDecoder();
export type SearchMatch = {
    q: string;
    kinds: number[];
    similarity?: number[];
};
const canonical = (v: string) => decoder.decode(encoder.encode(v));
const grams = (v: string) => { const c = Array.from(v), out = new Set<string>(); for (let i = 0; i < c.length - 2; i++)
    out.add('l3' + Array.from(encoder.encode(c.slice(i, i + 3).join('')), b => b.toString(16).padStart(2, '0')).join('')); return [...out]; };
export function float4ScoreSql(c: string, d: string): string {
    const scale = 'CASE ' + Array.from({ length: 18 }, (_, i) => `WHEN ${2 ** (i + 1)}*c>=d THEN ${2 ** (24 + i)}`).join(' ') + ' ELSE 4398046511104 END';
    return `(WITH ratio(c,d)AS(SELECT ${c},${d}), scaled AS(SELECT c,d,${scale} s FROM ratio WHERE d>0 AND c>0), rounded AS(SELECT c,d,s,CAST(c*s/d AS INTEGER)q,(c*s)%d r FROM scaled)SELECT coalesce((SELECT(q+CASE WHEN 2*r>d OR(2*r=d AND q%2=1)THEN 1 ELSE 0 END)/CAST(s AS REAL)FROM rounded),0))`;
}
export function searchIndexCtes(matches: SearchMatch[], params: (string | number | null)[]) {
    const descriptors = matches.map(({ q, kinds, similarity = [] }, n) => { const value = canonical(q), folded = postgresLower(value); return { n, kinds, similarity, folded, literal: grams(folded), tokens: postgresTrigrams(value) }; });
    const payload = JSON.stringify(descriptors);
    if (encoder.encode(payload).length > 1048576)
        throw Error('Native search query exceeds1MiB');
    params.push(payload);
    const p = '?' + params.length;
    params.push(POSTGRES_TEXT_PROFILE.id);
    const profile = '?' + params.length;
    const ctes = `search_gate AS MATERIALIZED(SELECT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id=${profile})profile,NOT EXISTS(SELECT 1 FROM app_search_build)clean),
 search_queries AS MATERIALIZED(SELECT CAST(j.key AS INTEGER)qid,json_extract(j.value,'$.folded')folded,json_extract(j.value,'$.kinds')kinds,json_extract(j.value,'$.similarity')similarity,json_extract(j.value,'$.literal')literal,json_extract(j.value,'$.tokens')tokens,json_array_length(j.value,'$.tokens')n FROM json_each(${p})j),
 search_terms AS MATERIALIZED(SELECT q.qid,k.value kind,'k'||k.value||g.value term,row_number()OVER(PARTITION BY q.qid,k.value ORDER BY coalesce(f.doc,0),g.value)position FROM search_queries q CROSS JOIN json_each(q.kinds)k CROSS JOIN json_each(q.literal)g LEFT JOIN app_search_frequency f ON f.term='k'||k.value||g.value AND f.col='literals'),
 search_literal AS MATERIALIZED(SELECT p.doc id,t.qid FROM search_terms t CROSS JOIN app_search_instances p ON p.term=t.term AND p.col='literals' WHERE t.position=1 UNION ALL SELECT d.id,q.qid FROM search_queries q CROSS JOIN json_each(q.kinds)k CROSS JOIN app_search_document d ON d.kind=k.value WHERE json_array_length(q.literal)=0 LIMIT 100001),
 search_trigram AS MATERIALIZED(SELECT p.doc id,q.qid FROM search_queries q CROSS JOIN json_each(q.similarity)k CROSS JOIN app_search_lengths l ON l.kind=k.value CROSS JOIN json_each(q.tokens)t CROSS JOIN app_search_instances p ON p.term='k'||k.value||'t'||l.trigram_count||'x'||t.value AND p.col='trigrams' WHERE 10*l.trigram_count>=3*q.n-1 AND 3*l.trigram_count<=10*q.n+1 LIMIT 20001),
 search_usage AS MATERIALIZED(SELECT(SELECT count(*)FROM search_literal)literal_visited,(SELECT count(*)FROM search_trigram)trigram_visited),
 search_shared AS MATERIALIZED(SELECT id,qid,count(*)c FROM search_trigram WHERE(SELECT literal_visited<=100000 AND trigram_visited<=20000 FROM search_usage)GROUP BY id,qid),
 search_scores AS MATERIALIZED(SELECT s.id,s.qid,${float4ScoreSql('s.c', 'q.n+d.trigram_count-s.c')}score FROM search_shared s CROSS JOIN app_search_document d ON d.id=s.id CROSS JOIN search_queries q ON q.qid=s.qid),
 search_matched AS MATERIALIZED(SELECT d.source_id,d.kind,l.qid FROM search_literal l CROSS JOIN app_search_document d ON d.id=l.id CROSS JOIN search_queries q ON q.qid=l.qid WHERE instr(d.folded,q.folded)>0 AND(SELECT literal_visited<=100000 AND trigram_visited<=20000 FROM search_usage) UNION SELECT d.source_id,d.kind,s.qid FROM search_scores s CROSS JOIN app_search_document d ON d.id=s.id WHERE s.score>=${Math.fround(0.3)})`;
    return { ctes, descriptors };
}
/**
 * Preserve all source ranking scores, including sub-threshold relational hits.
 * A substring contributes float4(0.9). Token cardinalities can prove an exact
 * similarity score cannot improve that floor, without evaluating its postings.
 * The one-token margin retains all float4 boundary cases for exact evaluation.
 */
export function rankingSql(kind: number, sourceId: string, q: string, params: (string | number | null)[]) {
    const value = canonical(q), tokens = postgresTrigrams(value);
    params.push(JSON.stringify(tokens));
    const p = '?' + params.length;
    params.push(postgresLower(value));
    const pattern = '?' + params.length;
    const shared = `(SELECT count(*) FROM app_search_posting p CROSS JOIN json_each(${p})q WHERE p.rowid=d.id AND instr(' '||p.trigrams||' ','k${kind}t'||d.trigram_count||'x'||q.value||' ')>0)`;
    const score = tokens.length === 0 ? '0' : `(WITH matched(c)AS MATERIALIZED(SELECT ${shared}) SELECT ${float4ScoreSql('c', tokens.length + '+d.trigram_count-c')} FROM matched)`;
    const floor = Math.fround(0.9);
    return `coalesce((SELECT CASE WHEN instr(d.folded,${pattern})>0 THEN CASE WHEN 10*min(${tokens.length},d.trigram_count)<9*max(${tokens.length},d.trigram_count)-1 THEN ${floor} ELSE max(${floor},${score}) END ELSE ${score} END FROM app_search_document d WHERE d.kind=${kind} AND d.source_id=${sourceId} AND d.ordinal=0),0)`;
}
