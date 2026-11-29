/** PostgreSQL hashtext for a canonical UUID's 36 ASCII bytes, expressed with
 * SQLite's fixed-width integer operations. Only used to preserve the existing
 * WebSub retry jitter. Source: PostgreSQL REL_17_STABLE src/common/hashfn.c,
 * https://github.com/postgres/postgres/blob/REL_17_STABLE/src/common/hashfn.c
 * Local integration checks the signed result against PostgreSQL itself.
 * This is not a general text hash or a cryptographic primitive.
 */
export function postgresUuidHashSql(column:string):string {
  if(!/^[a-z_][a-z_0-9]*\.[a-z_][a-z_0-9]*$/i.test(column))throw new Error('Expected a qualified UUID column');
  const u=(x:string)=>`((${x}) & 4294967295)`;
  const rot=(x:string,n:number)=>u(`(${x} << ${n}) | (${x} >> ${32-n})`);
  // SQLite does not expose XOR; operands here are unsigned 32-bit integers.
  const xor=(x:string,y:string)=>`((${x} | ${y}) - (${x} & ${y}))`;
  const seed=0x9e3779b9+36+3923095;
  const stages=[`h0 AS MATERIALIZED (SELECT ${column} AS id,${seed} AS a,${seed} AS b,${seed} AS c)`];
  const step=(updates:Partial<Record<'a'|'b'|'c',string>>)=>{
    const n=stages.length;stages.push(`h${n} AS MATERIALIZED (SELECT id,${(['a','b','c'] as const).map(k=>`${updates[k]??k} AS ${k}`).join(',')} FROM h${n-1})`);
  };
  const word=(start:number)=>Array.from({length:4},(_,i)=>`(unicode(substr(id,${start+i},1)) << ${8*i})`).join('+');
  for(let block=0;block<3;block++){
    step({a:u(`a+${word(block*12+1)}`),b:u(`b+${word(block*12+5)}`),c:u(`c+${word(block*12+9)}`)});
    for(const [x,y,z,n] of [['a','b','c',4],['b','c','a',6],['c','a','b',8],['a','b','c',16],['b','c','a',19],['c','a','b',4]] as const){
      step({[x]:xor(u(`${x}-${z}`),rot(z,n)),[z]:u(`${z}+${y}`)});
    }
  }
  for(const [x,y,n] of [['c','b',14],['a','c',11],['b','a',25],['c','b',16],['a','c',4],['b','a',14],['c','b',24]] as const){
    step({[x]:u(`${xor(x,y)}-${rot(y,n)}`)});
  }
  return `(WITH ${stages.join(',')} SELECT CASE WHEN c>=2147483648 THEN c-4294967296 ELSE c END FROM h${stages.length-1})`;
}
