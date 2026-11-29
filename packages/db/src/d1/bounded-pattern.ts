import {postgresIlikeGlob,postgresLower} from './postgres-trigram';
import {postgresLowerSql} from './postgres-lower-sql.mjs';

/** D1 rejects LIKE/GLOB patterns longer than this (wildcards included). Local Miniflare enforces it too with this
 * repo's wrangler (4.141.0, checked 2026-10-13); older local toolchains did not. */
export const D1_PATTERN_BYTES=50;

export interface BoundedIlike {
  /** SQL condition with `?` placeholders, to be ANDed into a WHERE clause. */
  sql:string;
  params:string[];
  /** Indices into `params` that are LIKE/GLOB patterns (all within the limit). */
  patternParams:number[];
  /** False when the condition is a superset of `column ILIKE pattern`; callers must re-check. */
  exact:boolean;
  mode:'glob'|'folded-glob'|'folded-contains'|'folded-glob-pieces';
}

const bytes=(s:string)=>new TextEncoder().encode(s).length;
const globLiteral=(c:string)=>c==='*'?'[*]':c==='?'?'[?]':c==='['?'[[]':c===']'?'[]]':c;
type Token={kind:'any'}|{kind:'one'}|{kind:'literal';text:string};

/** ILIKE pattern → tokens: `%`, `_`, and literal characters (backslash escapes). */
function tokens(pattern:string):Token[] {
  const out:Token[]=[],chars=Array.from(pattern);
  for(let i=0;i<chars.length;i++) {
    const c=chars[i]!;
    if(c==='\\'){if(++i===chars.length)throw new Error('ILIKE pattern ends with an escape');out.push({kind:'literal',text:chars[i]!});}
    else if(c==='%')out.push({kind:'any'});
    else if(c==='_')out.push({kind:'one'});
    else out.push({kind:'literal',text:c});
  }
  return out;
}

/**
 * `column ILIKE pattern` for D1, keeping every emitted pattern within 50 bytes.
 * In order of preference: the case-class GLOB on the raw column; a lower-case
 * GLOB on the pinned-folded column; an exact `instr` for `%literal%`; and, for
 * long patterns with inner wildcards, an AND of bounded pieces that is a
 * superset of the match (`exact: false`). `column` must be a trusted SQL
 * expression, never user input.
 */
export function boundedIlikeSql(column:string,pattern:string):BoundedIlike {
  const glob=postgresIlikeGlob(pattern);
  if(bytes(glob)<=D1_PATTERN_BYTES)return {sql:`${column} GLOB ?`,params:[glob],patternParams:[0],exact:true,mode:'glob'};
  const fold=postgresLowerSql(column),parts=tokens(pattern);
  const lowered=parts.map(t=>t.kind==='any'?'*':t.kind==='one'?'?':Array.from(postgresLower(t.text)).map(globLiteral).join('')).join('');
  if(bytes(lowered)<=D1_PATTERN_BYTES)return {sql:`${fold} GLOB ?`,params:[lowered],patternParams:[0],exact:true,mode:'folded-glob'};
  const inner=parts.slice(1,-1);
  if(parts.length>=2&&parts[0]?.kind==='any'&&parts.at(-1)?.kind==='any'&&inner.every(t=>t.kind==='literal')) {
    const literal=inner.map(t=>t.kind==='literal'?t.text:'').join('');
    return {sql:`instr(${fold},?)>0`,params:[postgresLower(literal)],patternParams:[],exact:true,mode:'folded-contains'};
  }
  // Literal runs between `%`; each piece keeps its runs' order and the pattern's anchors.
  const runs:string[][]=[[]];
  for(const t of parts){if(t.kind==='any')runs.push([]);else runs.at(-1)!.push(t.kind==='one'?'?':Array.from(postgresLower(t.text)).map(globLiteral).join(''));}
  const anchoredStart=parts[0]?.kind!=='any',anchoredEnd=parts.at(-1)?.kind!=='any';
  const conditions:string[]=[],params:string[]=[],patternParams:number[]=[];
  const emit=(body:string,first:boolean,last:boolean)=>{const p=(first&&anchoredStart?'':'*')+body+(last&&anchoredEnd?'':'*');patternParams.push(params.length);params.push(p);conditions.push(`${fold} GLOB ?`);};
  const segments=runs.map((run,i)=>({text:run.join(''),first:i===0,last:i===runs.length-1})).filter(s=>s.text.length>0||s.first||s.last);
  let piece:string[]=[],pieceFirst=false,pieceLast=false;
  const flush=()=>{if(piece.length){emit(piece.join('*'),pieceFirst,pieceLast);piece=[];pieceFirst=pieceLast=false;}};
  for(const s of segments) {
    if(bytes('*'+s.text+'*')>D1_PATTERN_BYTES) {
      flush();
      // An oversized literal run: exact substring checks on its wildcard-free parts.
      for(const part of s.text.split('?').filter(Boolean)){const text=part.replace(/\[(.)\]/gu,'$1');params.push(text);conditions.push(`instr(${fold},?)>0`);}
      continue;
    }
    const candidate=[...piece,s.text];
    if(piece.length&&bytes('*'+candidate.join('*')+'*')>D1_PATTERN_BYTES)flush();
    if(!piece.length)pieceFirst=s.first;
    piece.push(s.text);pieceLast=s.last;
  }
  flush();
  return {sql:conditions.length?'('+conditions.join(' AND ')+')':'1',params,patternParams,exact:false,mode:'folded-glob-pieces'};
}
