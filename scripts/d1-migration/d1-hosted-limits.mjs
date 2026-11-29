/**
 * Hosted Cloudflare D1 per-statement limits that local workerd/Miniflare
 * SQLite does not enforce (https://developers.cloudflare.com/d1/platform/limits/):
 * at most 32 arguments per SQL function, 100 bound parameters per query and
 * 100,000 bytes per statement. A statement over any of them passes every local
 * suite and then fails at prepare time on hosted D1.
 *
 * This file is plain ESM with no imports on purpose: d1-limits-preload.mjs also
 * injects its source into Miniflare's D1 Durable Object, so every statement
 * that reaches local D1 (Node-side or from inside a workerd script) is checked.
 *
 * What counts as a function call: an unquoted identifier or a quoted identifier
 * ("x", `x`, [x]) immediately followed by "(", plus the keyword-named functions
 * replace/like/glob/match/regexp/if. NOT a function call:
 * - any other SQL keyword followed by "(" (IN, VALUES, EXISTS, CAST, RAISE,
 *   OVER, FILTER, CHECK, UNIQUE, KEY, CONFLICT, USING, AS, DEFAULT, SET, ...);
 * - LIKE/GLOB/MATCH/REGEXP used as a binary operator (after an operand,
 *   optionally with NOT);
 * - a qualified name (schema.table();
 * - a name after TABLE/VIEW/INTO/REFERENCES/USING/PRAGMA/EXISTS (table, view,
 *   insert column, foreign-key, virtual-table module and pragma lists) or the
 *   target of CREATE INDEX ... ON t(;
 * - a CTE/view column list: name(...) AS [NOT] [MATERIALIZED] (;
 * - a name directly after an operand, i.e. a column type with a size such as
 *   "c" VARCHAR(10) or NUMERIC(10,2).
 * Arguments are the top-level commas inside the call plus one; () and (*) are
 * zero; terms after an aggregate's top-level ORDER BY are not arguments.
 * Known blind spots: user-defined/vtab functions with keyword names other than
 * the six above, and SQL that is not valid SQLite (it is tokenized, never
 * parsed or rejected). Other hosted limits (100 columns per table/result,
 * 50-byte LIKE/GLOB patterns, 2 MB values) are not checked here.
 */
export const D1_HOSTED_LIMITS=Object.freeze({functionArguments:32,boundParameters:100,statementBytes:100000});

const KEYWORDS=new Set(('ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN BETWEEN BY '+
  'CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP '+
  'DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC DETACH DISTINCT DO DROP EACH ELSE END ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN '+
  'FAIL FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY '+
  'INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN KEY LAST LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL '+
  'NULLS OF OFFSET ON OR ORDER OTHERS OUTER OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP '+
  'REINDEX RELEASE RENAME REPLACE RESTRICT RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN TIES TO '+
  'TRANSACTION TRIGGER UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT').split(' '));
const FUNCTION_KEYWORDS=new Set(['REPLACE','LIKE','GLOB','MATCH','REGEXP','IF']);
const OPERATOR_KEYWORDS=new Set(['LIKE','GLOB','MATCH','REGEXP']);
const OPERAND_KEYWORDS=new Set(['NULL','CURRENT_DATE','CURRENT_TIME','CURRENT_TIMESTAMP','END']);
const LIST_OWNERS=new Set(['TABLE','VIEW','INTO','REFERENCES','USING','PRAGMA','EXISTS']);
const OPERATORS=['->>','->','||','<=','>=','==','!=','<>','<<','>>'];

const isDigit=c=>c>='0'&&c<='9';
const isIdentStart=c=>(c>='a'&&c<='z')||(c>='A'&&c<='Z')||c==='_'||c>'\x7f';
const isIdent=c=>isIdentStart(c)||isDigit(c)||c==='$';
const isSpace=c=>c===' '||c==='\n'||c==='\t'||c==='\r'||c==='\f'||c==='\v';
function quoted(sql,i,q) {
  for(let j=i+1;j<sql.length;j++)if(sql[j]===q){if(sql[j+1]===q)j++;else return j+1;}
  return sql.length;
}

/** SQLite lexer subset: tokens are {type,text,start,end}; whitespace and comments are dropped. */
export function tokenizeSqlite(sql) {
  const tokens=[],n=sql.length;let i=0;
  const push=(type,start)=>tokens.push({type,text:sql.slice(start,i),start,end:i});
  while(i<n) {
    const c=sql[i],start=i;
    if(isSpace(c)){i++;continue;}
    if(c==='-'&&sql[i+1]==='-'){const e=sql.indexOf('\n',i);i=e<0?n:e+1;continue;}
    if(c==='/'&&sql[i+1]==='*'){const e=sql.indexOf('*/',i+2);i=e<0?n:e+2;continue;}
    if(c==="'"){i=quoted(sql,i,"'");push('string',start);continue;}
    if((c==='x'||c==='X')&&sql[i+1]==="'"){i=quoted(sql,i+1,"'");push('blob',start);continue;}
    if(c==='"'||c==='`'){i=quoted(sql,i,c);push('quoted',start);continue;}
    if(c==='['){const e=sql.indexOf(']',i+1);i=e<0?n:e+1;push('quoted',start);continue;}
    if(c==='?'){i++;while(i<n&&isDigit(sql[i]))i++;push('param',start);continue;}
    if((c===':'||c==='@'||c==='$')&&i+1<n&&isIdent(sql[i+1])){i++;while(i<n&&isIdent(sql[i]))i++;push('param',start);continue;}
    if(isDigit(c)||(c==='.'&&isDigit(sql[i+1]??''))) {
      if(c==='0'&&(sql[i+1]==='x'||sql[i+1]==='X')){i+=2;while(i<n&&/[0-9a-fA-F_]/.test(sql[i]))i++;}
      else {
        while(i<n&&(isDigit(sql[i])||sql[i]==='_'))i++;
        if(sql[i]==='.'){i++;while(i<n&&(isDigit(sql[i])||sql[i]==='_'))i++;}
        if((sql[i]==='e'||sql[i]==='E')&&(isDigit(sql[i+1]??'')||((sql[i+1]==='+'||sql[i+1]==='-')&&isDigit(sql[i+2]??'')))){i+=2;while(i<n&&isDigit(sql[i]))i++;}
      }
      push('number',start);continue;
    }
    if(isIdentStart(c)){while(i<n&&isIdent(sql[i]))i++;push('word',start);continue;}
    const op=OPERATORS.find(o=>sql.startsWith(o,i));
    if(op){i+=op.length;push('op',start);continue;}
    i++;push('(),;.'.includes(c)?c:'op',start);
  }
  return tokens;
}

const upper=token=>token?.type==='word'?token.text.toUpperCase():null;
function endsOperand(token) {
  if(!token)return false;
  if(['quoted','string','blob','number','param',')'].includes(token.type))return true;
  const word=upper(token);
  return word!==null&&(!KEYWORDS.has(word)||OPERAND_KEYWORDS.has(word));
}
function unquote(token) {
  if(token.type!=='quoted')return token.text;
  const body=token.text.slice(1,-1);
  return token.text[0]==='['?body:body.replaceAll(token.text[0]+token.text[0],token.text[0]);
}
// CREATE [UNIQUE] INDEX [IF NOT EXISTS] [schema.]name ON <target>(
function isIndexTarget(tokens,on) {
  let j=on-1;
  if(tokens[j]?.type!=='word'&&tokens[j]?.type!=='quoted')return false;
  j--;
  if(tokens[j]?.type==='.'){j--;if(tokens[j]?.type!=='word'&&tokens[j]?.type!=='quoted')return false;j--;}
  if(upper(tokens[j])==='EXISTS'&&upper(tokens[j-1])==='NOT'&&upper(tokens[j-2])==='IF')j-=3;
  return upper(tokens[j])==='INDEX';
}
function callName(tokens,k,close) {
  const token=tokens[k],prev=tokens[k-1],word=upper(token);
  if(token.type!=='word'&&token.type!=='quoted')return null;
  if(word!==null&&KEYWORDS.has(word)) {
    if(!FUNCTION_KEYWORDS.has(word))return null;
    if(OPERATOR_KEYWORDS.has(word)&&endsOperand(upper(prev)==='NOT'?tokens[k-2]:prev))return null;
    return token.text;
  }
  if(prev?.type==='.'||endsOperand(prev))return null;
  const owner=upper(prev);
  if(owner!==null&&(LIST_OWNERS.has(owner)||(owner==='ON'&&isIndexTarget(tokens,k-1))))return null;
  if(close>=0) {
    let j=close+1;
    if(upper(tokens[j])==='AS'){j++;if(upper(tokens[j])==='NOT')j++;if(upper(tokens[j])==='MATERIALIZED')j++;if(tokens[j]?.type==='(')return null;}
  }
  return unquote(token);
}
function countArguments(tokens,open,close) {
  let depth=0,commas=0,any=false;
  if(close===open+2&&tokens[open+1].type==='op'&&tokens[open+1].text==='*')return 0;
  for(let j=open+1;j<close;j++) {
    const token=tokens[j];
    if(token.type==='('){depth++;any=true;continue;}
    if(token.type===')'){depth--;continue;}
    if(depth===0&&token.type===','){commas++;continue;}
    if(depth===0&&upper(token)==='ORDER'&&any)break;
    any=true;
  }
  return any?commas+1:0;
}
function analyze(sql) {
  const tokens=tokenizeSqlite(sql),match=new Array(tokens.length).fill(-1),stack=[];
  for(let k=0;k<tokens.length;k++){if(tokens[k].type==='(')stack.push(k);else if(tokens[k].type===')'&&stack.length)match[stack.pop()]=k;}
  const calls=[];let parameters=0;const named=new Map();
  for(let k=0;k<tokens.length;k++) {
    const token=tokens[k];
    if(token.type==='param') {
      if(token.text==='?')parameters++;
      else if(token.text[0]==='?')parameters=Math.max(parameters,Number(token.text.slice(1)));
      else if(!named.has(token.text))named.set(token.text,++parameters);
      continue;
    }
    if(tokens[k+1]?.type!=='(')continue;
    const name=callName(tokens,k,match[k+1]);
    if(name===null)continue;
    const close=match[k+1]<0?tokens.length:match[k+1];
    calls.push({name,args:countArguments(tokens,k+1,close),start:token.start,end:close<tokens.length?tokens[close].end:sql.length});
  }
  return {calls,parameters};
}

/** Every function call with its argument count, in source order. */
export function sqlFunctionCalls(sql) {return analyze(sql).calls;}
/** Highest parameter slot SQLite allocates (sqlite3_bind_parameter_count). */
export function sqlParameterCount(sql) {return analyze(sql).parameters;}

export function d1HostedLimitViolations(sql,params=[]) {
  const L=D1_HOSTED_LIMITS,out=[],bytes=new TextEncoder().encode(sql).length;
  if(bytes>L.statementBytes)out.push({limit:'statementBytes',max:L.statementBytes,actual:bytes});
  const {calls,parameters}=analyze(sql);
  if(parameters>L.boundParameters)out.push({limit:'boundParameters',max:L.boundParameters,actual:parameters,source:'declared'});
  if(params.length>L.boundParameters)out.push({limit:'boundParameters',max:L.boundParameters,actual:params.length,source:'bound'});
  for(const call of calls)if(call.args>L.functionArguments)out.push({limit:'functionArguments',max:L.functionArguments,actual:call.args,function:call.name,offset:call.start,snippet:sql.slice(call.start,Math.min(call.end,call.start+120))});
  return out;
}

export function formatD1HostedLimitViolation(v) {
  if(v.limit==='functionArguments')return `${v.function}() has ${v.actual} arguments (max ${v.max}) at offset ${v.offset}: ${v.snippet}`;
  if(v.limit==='boundParameters')return v.source==='declared'?`statement declares ${v.actual} bound parameters (max ${v.max})`:`${v.actual} parameter values bound (max ${v.max})`;
  return `statement is ${v.actual} bytes (max ${v.max})`;
}

export function assertD1HostedLimits(sql,params=[],label='') {
  const found=d1HostedLimitViolations(sql,params);
  if(found.length)throw new Error((label?label+': ':'')+'D1 hosted limit exceeded: '+found.map(formatD1HostedLimitViolation).join('; '));
}
