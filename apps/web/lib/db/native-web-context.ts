import type {AnyD1Database} from 'drizzle-orm/d1';
// Narrow imports on purpose: the Workers entry bundles this module, and the
// package roots would drag the PostgreSQL driver and both schemas in with it.
import {currentNativeStorageScope,withNativeStorageScope,withNativeStorageResponseScope,NativeStorageUnavailableError} from '@tsukimi/db/native-storage-context';
import {validateNativeSearchOptions} from '@tsukimi/db/d1/native-identity';
import type {SongSearchOptions} from '@tsukimi/db/d1';
import {SearchBusyError} from '../search/budget-error';

export type NativeWebBinding=Pick<AnyD1Database,'prepare'|'batch'>;
export interface NativeWebOptions extends SongSearchOptions {
  /** Trusted immutable database/schema/deployment identity; never viewer input. */
  namespace:string;
}
/** The Worker's search budget decision for this request (cloudflare/search-budget.ts).
 * `ceilingRows` applies to an admitted request: once it has read that many rows,
 * further search statements are refused. */
export type NativeSearchAdmission=Readonly<{state:'admitted'|'denied'|'exempt';ceilingRows:number;retryAfterSeconds:number}>;
/** D1 rows read by this request as reported by statement receipts. `unknown`
 * counts statements whose rows were not reported (first/raw, missing meta,
 * failures); `pending` counts calls and tracked fills not yet settled. */
export interface NativeUsage {rowsRead:number;statements:number;pending:number;unknown:number}
export type NativeUsageSettled=(timeoutMs?:number)=>Promise<NativeUsage>;
/** `refused`: the request refused at least one statement its admission did
 * not cover (assertNativeSearchAdmitted), so its body may carry an error or a
 * busy notice under a 200. Not part of the usage the ledger charges. */
interface Meter extends NativeUsage {tracked:Set<Promise<void>>;refused:boolean}
interface NativeWebContext {readonly binding:NativeWebBinding;readonly options:Readonly<NativeWebOptions>;readonly search?:NativeSearchAdmission;readonly meter:Meter}
// Shared per isolate for the same reason as the storage scope itself: the
// Workers entry creates the context and the server bundle's copy reads it.
const OWNED=Symbol.for('@tsukimi/web/native-web-contexts');
const registry=globalThis as unknown as Record<symbol,WeakMap<object,Map<unknown,unknown>>|undefined>;
const owned=registry[OWNED]??=new WeakMap<object,Map<unknown,unknown>>();
const SETTLE_WAIT_MS=25000;

export function currentNativeWebContext():NativeWebContext|undefined {
  const value=currentNativeStorageScope();if(value===undefined)return undefined;
  if(!owned.has(value))throw new NativeStorageUnavailableError('Unsupported native storage composition');
  return value as NativeWebContext;
}
function validSearch(search:unknown):search is NativeSearchAdmission {
  const s=search as Record<string,unknown>|null|undefined;
  return !!s&&typeof s==='object'&&['admitted','denied','exempt'].includes(s.state as string)
    &&Number.isSafeInteger(s.ceilingRows)&&(s.ceilingRows as number)>=0&&Number.isSafeInteger(s.retryAfterSeconds)&&(s.retryAfterSeconds as number)>=0;
}
const rowsOf=(receipt:unknown)=>{const rows=(receipt as {meta?:{rows_read?:unknown}}|null)?.meta?.rows_read;return Number.isSafeInteger(rows)&&(rows as number)>=0?rows as number:undefined;};
function createNativeWebContext(input:NativeWebOptions&{binding:NativeWebBinding;search?:NativeSearchAdmission}):NativeWebContext {
  if(!input||!input.binding||typeof input.binding.prepare!=='function'||typeof input.binding.batch!=='function')throw Error('Native web binding required');
  if(typeof input.namespace!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(input.namespace))throw Error('Immutable native web namespace required');
  validateNativeSearchOptions(input);
  if(input.search!==undefined&&!validSearch(input.search))throw Error('Valid native search admission required');
  const options=Object.freeze({namespace:input.namespace,textProfile:input.textProfile,similarityThreshold:input.similarityThreshold,postingBudget:input.postingBudget});
  const original=input.binding,raw=new WeakMap<object,ReturnType<NativeWebBinding['prepare']>>();
  const meter:Meter={rowsRead:0,statements:0,pending:0,unknown:0,tracked:new Set(),refused:false};
  // The caller gets the original promise; a side chain records its receipts.
  const track=<T>(promise:Promise<T>,statements:number,count:(value:T)=>{rows:number;unknown:number})=>{
    meter.statements+=statements;meter.pending++;
    const done=()=>{meter.pending--;meter.tracked.delete(side);};
    const side:Promise<void>=Promise.resolve(promise).then(value=>{
      let c;try{c=count(value);}catch{c={rows:0,unknown:statements};}
      meter.rowsRead+=c.rows;meter.unknown+=c.unknown;done();
    },()=>{meter.unknown+=statements;done();});
    meter.tracked.add(side);return promise;
  };
  const check=()=>{if(currentNativeStorageScope()!==context)throw new NativeStorageUnavailableError('Native store belongs to a different or completed request');};
  const wrap=(statement:ReturnType<NativeWebBinding['prepare']>):ReturnType<NativeWebBinding['prepare']>=>{
    const proxy=new Proxy(statement,{get(target,key){const value=Reflect.get(target,key,target);if(typeof value!=='function')return value;return(...args:unknown[])=>{check();const result=value.apply(target,args);
      if(key==='bind')return wrap(result);
      if(key==='all'||key==='run')return track(result as Promise<unknown>,1,receipt=>{const rows=rowsOf(receipt);return rows===undefined?{rows:0,unknown:1}:{rows,unknown:0};});
      if(key==='first'||key==='raw')return track(result as Promise<unknown>,1,()=>({rows:0,unknown:1}));
      return result;};}});
    raw.set(proxy,statement);return proxy;
  };
  const binding=Object.freeze({
    prepare(sql:string){check();return wrap(original.prepare(sql));},
    batch(statements:Parameters<NativeWebBinding['batch']>[0]){check();const values=statements.map(statement=>{const value=raw.get(statement);if(!value)throw new NativeStorageUnavailableError('Foreign native prepared statement');return value;});
      return track(original.batch(values),values.length,receipts=>{
        if(!Array.isArray(receipts))return {rows:0,unknown:values.length};
        let rows=0,unknown=Math.max(0,values.length-receipts.length);
        for(const receipt of receipts.slice(0,values.length)){const r=rowsOf(receipt);if(r===undefined)unknown++;else rows+=r;}
        return {rows,unknown};
      });},
  }) as NativeWebBinding;
  const context:NativeWebContext=Object.freeze({binding,options,...(input.search?{search:Object.freeze({...input.search})}:{}),meter});
  owned.set(context,new Map());return context;
}
const snapshot=(meter:Meter):NativeUsage=>({rowsRead:meter.rowsRead,statements:meter.statements,pending:meter.pending,unknown:meter.unknown});
/** Resolves when every tracked statement has settled, or at the timeout. */
function settledUsage(meter:Meter,timeoutMs=SETTLE_WAIT_MS):Promise<NativeUsage> {
  return new Promise(resolve=>{
    let done=false;const finish=()=>{if(done)return;done=true;clearTimeout(timer);resolve(snapshot(meter));};
    const timer=setTimeout(finish,timeoutMs);
    const wait=()=>{if(done)return;if(!meter.tracked.size){finish();return;}void Promise.allSettled([...meter.tracked]).then(wait);};
    wait();
  });
}
/** Explicit root for one bounded unit of work (tests, non-streaming callers).
 * Without `search` there is no admission gate (tests and the parity harness). */
export function withNativeWebStorage<T>(input:NativeWebOptions&{binding:NativeWebBinding;search?:NativeSearchAdmission},run:()=>Promise<T>):Promise<T> {
  return withNativeStorageScope(createNativeWebContext(input),run);
}
/** Request root for the deployed entry: the scope lives until the streamed
 * response body has finished. Selected only by `cloudflare/native-backend.ts`.
 * The search admission is required; `onEnd` receives the usage at the end of
 * the body, a function that waits for statements still in flight, and whether
 * the request refused a statement (see Meter). It runs before the body
 * reports its end to any reader, so a reader that sees the end can rely on it. */
export async function withNativeWebResponse(input:NativeWebOptions&{binding:NativeWebBinding;search:NativeSearchAdmission},run:()=>Promise<Response>,onEnd?:(violation:Error|undefined,usage:NativeUsage,settled:NativeUsageSettled,refused:boolean)=>void):Promise<Response> {
  if(!input||!validSearch(input.search))throw Error('Valid native search admission required');
  const context=createNativeWebContext(input);
  return withNativeStorageResponseScope(context,run,violation=>onEnd?.(violation,snapshot(context.meter),timeoutMs=>settledUsage(context.meter,timeoutMs),context.meter.refused));
}
/** Starts `work` and holds the request's usage open until it settles. A cache
 * fill can outlive the body and runs its statements one at a time, so between
 * two of them the meter alone looks idle. Counted as pending, so a wait that
 * times out first is not a complete count. The scope is read before the work
 * starts: work that sets a violation cannot leave its promise unobserved.
 * Outside a native scope, `start()` as is. */
export function trackNativeWork<T>(start:()=>Promise<T>):Promise<T> {
  const context=currentNativeWebContext(),work=start();if(!context)return work;
  const meter=context.meter;meter.pending++;
  const released=work.finally(()=>{meter.pending--;meter.tracked.delete(side);});
  const side:Promise<void>=released.then(()=>{},()=>{});
  meter.tracked.add(side);return released;
}
/** The current request's metered D1 usage, or undefined outside a native scope. */
export function nativeWebUsage():NativeUsage|undefined {
  const context=currentNativeWebContext();return context?snapshot(context.meter):undefined;
}
/** Refuses a search statement the request's admission does not cover, before
 * any SQL is built. `isSearch` is false only for reads that match no query
 * text (the empty-query palette list). No admission means no gate. A refusal
 * is recorded for the end of the body (withNativeWebResponse): the response
 * may already have started, and the Worker must not share it. */
export function assertNativeSearchAdmitted(isSearch:boolean):void {
  const context=currentNativeWebContext(),search=context?.search;if(!context||!search)return;
  if(search.state==='denied'||(search.state==='exempt'&&isSearch)||(search.state==='admitted'&&context.meter.rowsRead>=search.ceilingRows)) {
    context.meter.refused=true;
    throw new SearchBusyError(search.retryAfterSeconds);
  }
}
/** Keeps this request's response out of the shared response cache, reported
 * at the end of the body like a refused statement (withNativeWebResponse).
 * For a page that rendered a degraded fallback because a dependency outside
 * APP_DB failed: the Worker must not serve that 200 to everyone for the
 * cache TTL. Outside a native scope (PostgreSQL, tests) it does nothing. */
export function withholdNativeResponse():void {
  const context=currentNativeWebContext();if(context)context.meter.refused=true;
}
/** Stable factory identity memoizes stores only within this trusted request. */
export function getNativeWebStore<T>(factory:(binding:NativeWebBinding,options:Readonly<NativeWebOptions>)=>T):T|undefined {
  const context=currentNativeWebContext();if(!context)return undefined;
  const stores=owned.get(context)!;
  if(!stores.has(factory))stores.set(factory,factory(context.binding,context.options));
  return stores.get(factory) as T;
}
