import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildSchema} from './schema.mjs';
import {D1_HOSTED_LIMITS,sqlFunctionCalls,sqlParameterCount,d1HostedLimitViolations,assertD1HostedLimits} from './d1-hosted-limits.mjs';

// Failure modes this guards (hosted D1 enforces them at prepare time; local
// workerd/Miniflare SQLite does not, so a local suite can pass while hosted D1
// rejects the statement):
// - a SQL function receiving more than 32 arguments (e.g. a wide json_object);
// - more than 100 bound parameters (declared ?NNN/named slots or bound values);
// - a statement longer than 100,000 UTF-8 bytes.
// Expected: the checker reports each with the function name and count, and does
// not report column/value/index/CTE lists that are not function calls.
const catalog=JSON.parse(readFileSync(new URL('./fixtures/application-catalog.json',import.meta.url)));
const list=(n,item=i=>'c'+i)=>Array.from({length:n},(_,i)=>item(i)).join(',');
const calls=sql=>sqlFunctionCalls(sql).map(c=>c.name+'/'+c.args);
const wide=list(33);

test('hosted D1 limits are the documented values',()=>{
  assert.deepEqual({...D1_HOSTED_LIMITS},{functionArguments:32,boundParameters:100,statementBytes:100000});
});

test('function arguments are top-level commas of a call, nested calls counted separately',()=>{
  assert.deepEqual(calls("SELECT json_object('a',1,'b',json_array(1,2,3)),f(g(1,2),(3,4)),count(*),random(),count(DISTINCT x)"),
    ['json_object/4','json_array/3','f/2','g/2','count/0','random/0','count/1']);
  assert.deepEqual(calls("SELECT group_concat(x, ',' ORDER BY y, z, w) FROM t"),['group_concat/2']);
  assert.deepEqual(calls('SELECT "json_object"(1,2), `abs`(-1), [max](1,2,3)'),['json_object/2','abs/1','max/3']);
  assert.deepEqual(calls("SELECT * FROM json_each(?1) j JOIN json_tree(x,'$.a') t ON lower(t.a)=lower(j.value)"),['json_each/1','json_tree/2','lower/1','lower/1']);
  assert.deepEqual(calls('SELECT CASE WHEN a THEN coalesce(b,c,d) ELSE iif(a,b,c) END,if(a,b,c)'),['coalesce/3','iif/3','if/3']);
});

test('strings, blobs, comments and quoted identifiers never contribute calls or commas',()=>{
  assert.deepEqual(calls("SELECT 'json_object(1,2,3' || 'it''s, (x' , X'00', f(1 /* ,2,(3 */, 2 -- ,3 )\n, 3), \"a,b(\" FROM [x,(y]"),['f/3']);
  assert.deepEqual(calls("SELECT f('a,b', \"c,\"\"d\", `e,``f`)"),['f/3']);
  assert.deepEqual(calls('SELECT f(1, 2'),['f/2'],'an unterminated fragment is still counted, not thrown');
  assert.deepEqual(calls("SELECT f('unterminated, ("),['f/1']);
});

test('column, value, index, CTE, view and constraint lists are not function calls',()=>{
  const cases=[
    `CREATE TABLE t(${wide})`,
    `CREATE TABLE IF NOT EXISTS "t" (${list(33,i=>'"c'+i+'" TEXT NOT NULL')}) STRICT`,
    `CREATE TEMP TABLE main.t(${wide})`,
    `CREATE TABLE t(a DECIMAL(10, 2), "b" VARCHAR(255), PRIMARY KEY(${wide}), UNIQUE(${wide}), CHECK(a IN (${wide})), FOREIGN KEY(${wide}) REFERENCES u(${wide}) ON DELETE CASCADE)`,
    `INSERT INTO t(${wide}) VALUES(${wide}),(${wide}) ON CONFLICT(${wide}) DO UPDATE SET (${wide})=(${wide})`,
    `INSERT OR REPLACE INTO main."t" (${wide}) VALUES (${wide})`,
    `REPLACE INTO t(${wide}) SELECT ${wide}`,
    `SELECT 1 WHERE x IN (${wide}) AND EXISTS(SELECT ${wide}) AND (${wide}) IS NOT NULL AND y NOT IN(${wide})`,
    `WITH c(${wide}) AS (SELECT ${wide}), d(${wide}) AS MATERIALIZED(SELECT 1), e(${wide}) AS NOT MATERIALIZED (SELECT 1) SELECT 1`,
    `WITH RECURSIVE n(${wide}) AS(SELECT 1) SELECT 1`,
    `CREATE VIEW v(${wide}) AS SELECT ${wide}`,
    `CREATE VIEW IF NOT EXISTS v(${wide}) AS SELECT 1`,
    `CREATE INDEX i ON t(${wide})`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "i" ON main.t(${wide}) WHERE a IS NOT NULL`,
    `CREATE VIRTUAL TABLE v USING fts5(${wide})`,
    `SELECT row_number() OVER (PARTITION BY ${wide} ORDER BY ${wide}), count(*) FILTER (WHERE a IN (${wide})) FROM t JOIN u USING (${wide}) WINDOW w AS (PARTITION BY ${wide})`,
    `SELECT CAST(a AS NUMERIC(10, 2)), RAISE(ABORT, 'x')`,
    'PRAGMA table_info(t)',
  ];
  for(const sql of cases)assert.deepEqual(sqlFunctionCalls(sql).filter(c=>c.args>2),[],sql);
  assert.deepEqual(calls(`CREATE UNIQUE INDEX i ON t(a, lower(b), json_extract(c, '$.x'))`),['lower/1','json_extract/2']);
  assert.deepEqual(calls(`CREATE TABLE t(a TEXT CHECK (a IS NULL OR coalesce(json_valid(a),0)), b DEFAULT (abs(-1)))`),['coalesce/2','json_valid/1','abs/1']);
  assert.deepEqual(calls(`WITH c(a) AS (SELECT max(1,2)) SELECT min(a,3) AS m FROM c`),['max/2','min/2']);
  assert.deepEqual(calls('SELECT f(x) AS y, g(1) FROM t'),['f/1','g/1']);
});

test('keyword-named functions are calls, but LIKE/GLOB/MATCH/REGEXP after an operand are operators',()=>{
  assert.deepEqual(calls("SELECT replace(a,'b','c'), like('%a%',b), glob('*', c), x LIKE (?), y NOT LIKE ('%'||?), z GLOB (?) , q MATCH (?) FROM t"),['replace/3','like/2','glob/2']);
  assert.deepEqual(calls("SELECT a FROM t WHERE (like(?1,a,'\\')) OR NOT glob(?2,a)"),['like/3','glob/2']);
  assert.deepEqual(calls('SELECT a FROM t WHERE a=? AND b LIKE ? ESCAPE ?'),[]);
});

test('bound parameter slots follow sqlite3_bind_parameter_count',()=>{
  assert.equal(sqlParameterCount('SELECT ?,?,?'),3);
  assert.equal(sqlParameterCount('SELECT ?1,?1,?2'),2);
  assert.equal(sqlParameterCount('SELECT ?100'),100);
  assert.equal(sqlParameterCount('SELECT ?5, ?'),6);
  assert.equal(sqlParameterCount('SELECT :a, :a, @b, $c, ?'),4);
  assert.equal(sqlParameterCount("SELECT '?', \"?\" -- ?\n /* ? */"),0);
});

test('violations name the function and count; exact limits pass',()=>{
  const pairs=n=>list(n,i=>"'k"+i+"',v"+i);
  assert.deepEqual(d1HostedLimitViolations(`SELECT json_object(${pairs(16)}) FROM t`),[]);
  const [v]=d1HostedLimitViolations(`SELECT json_object(${pairs(17)}) FROM t`);
  assert.equal(v.limit,'functionArguments');assert.equal(v.function,'json_object');assert.equal(v.actual,34);assert.equal(v.max,32);
  assert.throws(()=>assertD1HostedLimits(`SELECT json_object(${pairs(17)})`,[],'fixture'),/fixture: D1 hosted limit exceeded: json_object\(\) has 34 arguments \(max 32\)/);
  assert.deepEqual(d1HostedLimitViolations(`SELECT 1 WHERE 1 IN (${list(100,()=>'?')})`,Array(100).fill(1)),[]);
  assert.deepEqual(d1HostedLimitViolations(`SELECT 1 WHERE 1 IN (${list(101,()=>'?')})`).map(x=>[x.limit,x.actual]),[['boundParameters',101]]);
  assert.deepEqual(d1HostedLimitViolations('SELECT ?101').map(x=>[x.limit,x.actual]),[['boundParameters',101]]);
  assert.deepEqual(d1HostedLimitViolations('SELECT 1',Array(101).fill(1)).map(x=>[x.limit,x.actual]),[['boundParameters',101]]);
  const pad=n=>"SELECT '"+'x'.repeat(n-9)+"'";
  assert.equal(Buffer.byteLength(pad(100000)),100000);
  assert.deepEqual(d1HostedLimitViolations(pad(100000)),[]);
  assert.deepEqual(d1HostedLimitViolations(pad(100001)).map(x=>[x.limit,x.actual]),[['statementBytes',100001]]);
  assert.deepEqual(d1HostedLimitViolations("SELECT '"+'é'.repeat(50000)+"'").map(x=>x.limit),['statementBytes'],'bytes are UTF-8, not UTF-16 units');
});

test('every native schema statement (DDL and triggers) stays within hosted D1 limits',t=>{
  const statements=buildSchema(catalog,{allowIncompleteForLocalTests:true}).statements;
  assert.ok(statements.length>100);
  let functions=0,widest={name:null,args:0};
  for(const s of statements){
    assert.deepEqual(d1HostedLimitViolations(s.sql),[],s.id);
    for(const c of sqlFunctionCalls(s.sql)){functions++;if(c.args>widest.args)widest={name:c.name,args:c.args,statement:s.id};}
  }
  t.diagnostic(JSON.stringify({statements:statements.length,functionCalls:functions,widest}));
});
