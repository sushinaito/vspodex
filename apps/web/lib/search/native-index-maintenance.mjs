/** Static SQL generator shared by schema construction and bounded verification. */
export const SEARCH_FIELDS = [
    { kind: 1, table: 'channel', key: 'id', column: 'display_name' },
    { kind: 2, table: 'channel', key: 'id', column: 'slug' },
    { kind: 3, table: 'channel', key: 'id', column: 'aliases', array: true },
    { kind: 4, table: 'stream', key: 'id', column: 'title' },
    { kind: 5, table: 'clip_video', key: 'id', column: 'title' },
    { kind: 6, table: 'clip_channel', key: 'id', column: 'display_name' },
    { kind: 7, table: 'clip_channel', key: 'id', column: 'platform_handle' },
    { kind: 8, table: 'stream_classification', key: 'stream_id', column: 'game_canonical' },
];
const HEX = "'0123456789ABCDEF'", HASH_BYTES = 12, CELLS = 0x555555555555n, PAIRS = 0x333333333333n, NIBBLES = 0x0f0f0f0f0f0fn;
const CRC_TABLE = Array.from({ length: 256 }, (_, i) => { let v = i; for (let k = 0; k < 8; k++)
    v = v & 1 ? v >>> 1 ^ 3988292384 : v >>> 1; return v >>> 0; });
/** pg_trgm keeps the low three bytes of PostgreSQL's legacy CRC-32 for a trigram that is not three ASCII bytes. */
const trigramHash = bytes => { let v = 4294967295; for (const b of bytes)
    v = (CRC_TABLE[v >>> 24 ^ b] ^ v << 8) >>> 0; return ~v & 16777215; };
const zeroHash = length => trigramHash(new Uint8Array(length));
const nibbleHash = (length, distance, nibble) => { const bytes = new Uint8Array(length); bytes[length - 1 - (distance >> 1)] = nibble << (distance & 1 ? 4 : 0); return trigramHash(bytes) ^ zeroHash(length); };
/** One hash bit per two-bit cell. Adding at most three such values cannot carry, and the low bit of each cell is their XOR. */
const cells = value => { let out = 0n; for (let bit = 0; bit < 24; bit++)
    if (value >>> bit & 1)
        out |= 1n << BigInt(2 * bit); return out; };
const xorCells = terms => { while (terms.length > 1)
    terms = Array.from({ length: Math.ceil(terms.length / 3) }, (_, i) => `((${terms.slice(3 * i, 3 * i + 3).join('+')})&${CELLS})`); return terms[0]; };
/**
 * The hash is affine over GF(2) in the input bits: for one byte length it equals the hash of that many zero bytes
 * XOR one constant per input nibble, chosen by the nibble's distance from the end. SQLite has neither an XOR operator
 * nor a loop that reads no rows, so this evaluates the identical value from constants alone. It covers every
 * well-formed trigram (three characters of at most four bytes); `h` is its upper-case hex.
 */
function trigramHashCellsSql(h) {
    for (let length = 1; length <= HASH_BYTES; length++)
        for (let distance = 0; distance < 2 * length; distance++)
            for (let nibble = 1; nibble < 16; nibble++)
                if (nibbleHash(length, distance, nibble) !== nibbleHash(HASH_BYTES, distance, nibble))
                    throw Error('Trigram hash constants depend on length');
    const zero = `CASE length(${h})${Array.from({ length: HASH_BYTES - 3 }, (_, n) => ` WHEN ${2 * n + 8} THEN ${cells(zeroHash(n + 4))}`).join('')} END`;
    return xorCells([zero, ...Array.from({ length: 2 * HASH_BYTES }, (_, distance) => `CAST(substr('${Array.from({ length: 16 }, (_, nibble) => String(cells(nibbleHash(HASH_BYTES, distance, nibble))).padStart(15, '0')).join('')}',15*instr(${HEX},substr('${'0'.repeat(2 * HASH_BYTES)}'||${h},${-distance - 1},1))-14,15)AS INTEGER)`)]);
}
/** Packs the cells back into three bytes. SQLite gives |, & and >> one precedence level, so every shift is parenthesized. */
function trigramHashTokenSql(s) {
    const pairs = `((${s}|(${s}>>1))&${PAIRS})`, nibbles = `((${pairs}|(${pairs}>>2))&${NIBBLES})`, bytes = `(${nibbles}|(${nibbles}>>4))`;
    return `printf('%02x%02x%02x',${bytes}&255,(${bytes}>>16)&255,(${bytes}>>32)&255)`;
}
/**
 * One pass per value, linear in its length. Row i of `scan` holds folded character i (f), whether it is a word
 * character (w), the two preceding padded word characters (a,b) and the two preceding folded characters (p,q).
 * A row's trigram is hexed by the next row (h) and hashed by the row after that (g,s), so each profile lookup and
 * each hash is evaluated once from stored columns. `single` promises that `inputs` yields at most one row with k=0.
 */
export function nativeSearchBuildSql(inputs, { single = false } = {}) {
    const fold = c => `coalesce((SELECT mapped FROM app_postgres_lower WHERE scalar=unicode(${c})),${c})`;
    const word = c => `coalesce((SELECT last>=unicode(${c})FROM app_search_word_range WHERE first<=unicode(${c})ORDER BY first DESC LIMIT 1),0)`;
    const byte = `((instr(${HEX},substr(c.h,c.pos,1))-1)*16+instr(${HEX},substr(c.h,c.pos+1,1))-1)`, xor = (a, b) => `((${a}|${b})-(${a}&${b}))`;
    // Only text that is not well-formed UTF-8 can form a longer trigram; it keeps the byte-at-a-time table walk.
    const walked = `(WITH RECURSIVE crc(h,pos,value)AS(SELECT g,1,4294967295 UNION ALL SELECT c.h,c.pos+2,${xor('((c.value<<8)&4294967295)', 'x.value')} FROM crc c JOIN app_search_crc x ON x.code=${xor('(c.value>>24)', byte)} WHERE c.pos<=length(c.h))SELECT printf('%02x%02x%02x',(4294967295-value)&255,((4294967295-value)>>8)&255,((4294967295-value)>>16)&255)FROM crc WHERE pos>length(h))`;
    return `WITH RECURSIVE input(k,v)AS MATERIALIZED(${inputs}),
 scan(k,i,rest,f,w,a,b,pw,p,q,h,g,s)AS(SELECT k,1,substr(v,2),${fold('substr(v,1,1)')},${word('substr(v,1,1)')},' ',' ',0,NULL,NULL,NULL,NULL,NULL FROM input
 UNION ALL SELECT k,i+1,substr(rest,2),${fold('substr(rest,1,1)')},${word('substr(rest,1,1)')},CASE WHEN w THEN b ELSE ' ' END,CASE WHEN w THEN f ELSE ' ' END,w,q,f,CASE WHEN w THEN hex(a||b||f)WHEN pw THEN hex(a||b||' ')END,h,
 CASE WHEN length(h)BETWEEN 8 AND ${2 * HASH_BYTES} THEN ${trigramHashCellsSql('h')} END FROM scan WHERE f<>'' OR pw OR h IS NOT NULL),
 tokens AS(SELECT k,i,f,CASE WHEN p IS NOT NULL AND f<>'' THEN 'l3'||lower(hex(p||q||f))END literal,CASE WHEN length(g)=6 THEN lower(g)WHEN s IS NOT NULL THEN ${trigramHashTokenSql('s')} WHEN g IS NOT NULL THEN ${walked} END hash FROM scan)
 SELECT ${single ? '0 k' : 'k'},coalesce(group_concat(f,'' ORDER BY i),'')folded,coalesce(replace(group_concat(DISTINCT literal ORDER BY literal)FILTER(WHERE literal IS NOT NULL),',',' '),'')literals,json_group_array(DISTINCT hash ORDER BY hash)FILTER(WHERE hash IS NOT NULL)hashes FROM tokens ${single ? 'HAVING count(*)>0' : 'GROUP BY k'}`;
}
