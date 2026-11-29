import {customType} from 'drizzle-orm/sqlite-core';

/** Same Date DTO as PostgreSQL; source copies retain all six fractional digits. */
export const utcTimestamp=customType<{data:Date;driverData:string}>({
  dataType:()=> 'text',
  toDriver(value) {
    if(!(value instanceof Date)||!Number.isFinite(value.valueOf())) throw new Error('Invalid D1 timestamp');
    const iso=value.toISOString();
    if(!/^\d{4}-/.test(iso)||iso.startsWith('0000')) throw new Error('D1 timestamp year out of range');
    return iso.replace(/\.(\d{3})Z$/,'.$1000Z');
  },
  fromDriver(value) {
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) throw new Error('Invalid stored D1 timestamp');
    const date=new Date(value);if(!Number.isFinite(date.valueOf())) throw new Error('Invalid stored D1 timestamp');
    return date;
  },
});

/** Application counters use Number; transfers use text for the full int64 range. */
export const safeInteger=customType<{data:number;driverData:number}>({
  dataType:()=> 'integer',
  toDriver(value) {if(!Number.isSafeInteger(value)) throw new Error('Unsafe D1 integer');return value;},
  fromDriver(value) {if(!Number.isSafeInteger(value)) throw new Error('Unsafe stored D1 integer; use an explicit text projection');return value;},
});

type Json = null | boolean | number | string | Json[] | {[key:string]:Json};
const utf8=new TextEncoder();
function validJsonString(value:string) {
  for(let i=0;i<value.length;i++) {
    const code=value.charCodeAt(i);
    if(code===0) throw new Error('NUL is not valid PostgreSQL JSON text');
    if(code>=0xd800&&code<=0xdbff) {
      const low=value.charCodeAt(++i);
      if(!(low>=0xdc00&&low<=0xdfff)) throw new Error('Invalid Unicode in JSON');
    } else if(code>=0xdc00&&code<=0xdfff) throw new Error('Invalid Unicode in JSON');
  }
}
function decimal(value:number):string {
  const input=value.toString();
  if(!input.includes('e')) return input;
  const [coefficient,exponent]=input.split('e') as [string,string];
  const sign=coefficient.startsWith('-')?'-':'';
  const unsigned=sign?coefficient.slice(1):coefficient;
  const point=(unsigned.indexOf('.')<0?unsigned.length:unsigned.indexOf('.'))+Number(exponent);
  const digits=unsigned.replace('.','');
  if(point<=0) return sign+'0.'+'0'.repeat(-point)+digits;
  if(point>=digits.length) return sign+digits+'0'.repeat(point-digits.length);
  return sign+digits.slice(0,point)+'.'+digits.slice(point);
}
function canonicalJson(value:Json):string {
  if(value===null) return 'null';
  if(typeof value==='number') return decimal(value);
  if(typeof value==='string'||typeof value==='boolean') return JSON.stringify(value);
  if(Array.isArray(value)) return '['+value.map(canonicalJson).join(', ')+']';
  const keys=Object.keys(value).map(key=>({key,bytes:utf8.encode(key)}));
  keys.sort((a,b)=>{
    if(a.bytes.length!==b.bytes.length) return a.bytes.length-b.bytes.length;
    for(let i=0;i<a.bytes.length;i++) if(a.bytes[i]!==b.bytes[i]) return a.bytes[i]!-b.bytes[i]!;
    return 0;
  });
  return '{'+keys.map(({key})=>JSON.stringify(key)+': '+canonicalJson(value[key]!)).join(', ')+'}';
}

/** Match jsonb::text for ordinary JS JSON values, including UTF-8 key order,
 * decimal exponents and separator spaces used by the existing byte guards.
 * Migration copies retain the original JSON text and do not parse int64 values.
 */
export function encodeJsonb(value:unknown):string {
  const encoded=JSON.stringify(value,(key,item:unknown)=>{
    validJsonString(key);
    if(typeof item==='string') validJsonString(item);
    if(typeof item==='number'&&!Number.isFinite(item)) throw new Error('Non-finite JSON number');
    return item;
  });
  if(encoded===undefined) throw new Error('Undefined D1 JSON value');
  return canonicalJson(JSON.parse(encoded) as Json);
}

export const jsonValue=customType<{data:unknown;driverData:string}>({
  dataType:()=> 'text',
  toDriver:encodeJsonb,
  fromDriver:JSON.parse,
});
