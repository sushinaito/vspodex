/** Hosted D1 rejects, at prepare time, any SQL function call with more than 32
 * arguments; local workerd/Miniflare SQLite does not enforce that limit. */
export const D1_MAX_FUNCTION_ARGUMENTS=32;
const FIRST_PAIRS=D1_MAX_FUNCTION_ARGUMENTS/2,INSERT_PAIRS=(D1_MAX_FUNCTION_ARGUMENTS-1)/2|0;
const KEY=/^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * SQL for json_object(k1,v1,...,kn,vn) over any number of pairs without a call
 * exceeding the hosted D1 argument limit: one json_object of up to 16 pairs,
 * then json_insert calls of up to 15 pairs (1+30 arguments). json_insert
 * appends new keys in order and stores a SQL NULL as JSON null (json_patch
 * would drop null members), so the text is byte-identical to the single
 * json_object: same keys, order, value types and NULL-valued keys.
 * Keys must be plain unique identifiers (they are spliced into the SQL and the
 * JSON path); values are SQL expressions owned by the caller.
 */
export function d1JsonObjectSql(entries:readonly (readonly [key:string,value:string])[]):string {
  const keys=new Set<string>();
  for(const [key] of entries){if(!KEY.test(key)||keys.has(key))throw new Error('Invalid JSON object key');keys.add(key);}
  let sql='json_object('+entries.slice(0,FIRST_PAIRS).map(([k,v])=>"'"+k+"',"+v).join(',')+')';
  for(let i=FIRST_PAIRS;i<entries.length;i+=INSERT_PAIRS)sql='json_insert('+sql+','+entries.slice(i,i+INSERT_PAIRS).map(([k,v])=>"'$."+k+"',"+v).join(',')+')';
  return sql;
}
