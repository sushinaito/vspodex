import {performance} from 'node:perf_hooks';
import type {AnyD1Database} from 'drizzle-orm/d1';
import {CORRECTION_FENCE_SQL,CORRECTION_DEADLINE_MAX_WINDOW_MS,CORRECTION_WRITER_OWNER} from '@tsukimi/db/d1/correction-deadline';

type CorrectionBinding=Pick<AnyD1Database,'prepare'|'batch'>;
type PreparedStatement=ReturnType<CorrectionBinding['prepare']>;
export interface TrackedCorrectionBinding {
  binding:CorrectionBinding;
  whenIdle():Promise<void>;
  status():Readonly<{pending:number}>;
}

/** Every fenced corrections batch ends with this statement (see @tsukimi/db/d1 correction-deadline). */
export {CORRECTION_FENCE_SQL};
/** The fence window. The remote client gives up after 30 s; a batch D1 has not
 * finished 40 s after dispatch rolls back instead of landing. The worker's clock
 * sets the deadline; the D1 bridge refuses any deadline more than
 * CORRECTION_DEADLINE_MAX_WINDOW_MS past the request's signed issue time, so a
 * clock jump between the two cannot stretch it. */
export const CORRECTION_FENCE_MS=40_000;
/** Plain reads: SELECT, or WITH without a write, after leading comments. */
const READ_SQL=/^(?:\s+|\/\*[^]*?\*\/|--[^\n]*(?:\n|$))*(?:select\b|with\b(?![^]*\b(?:insert|update|delete|replace)\b))/i;

/** Private correction composition only. Track the actual native promises;
 * public timeout wrappers cannot shorten their physical ownership. Local
 * settlement is not a claim about rollback/cancellation or database outcome. */
export function createTrackedCorrectionBinding(
  original:CorrectionBinding,
  options:{drainMs?:number;fence?:{windowMs:number;owner:string;now?:()=>number}}={},
):TrackedCorrectionBinding {
  const drainMs=options.drainMs??55000,fence=options.fence;
  if(!original||typeof original.prepare!=='function'||typeof original.batch!=='function'
    ||!Number.isSafeInteger(drainMs)||drainMs<1||drainMs>55000)throw Error('Invalid tracked correction binding');
  // With a fence every write goes through a fenced batch; single statements may only read.
  // The owner is this process's claim on the corrections writer (see claimCorrectionsWriter).
  if(fence!==undefined&&(!fence||typeof fence!=='object'||!Number.isSafeInteger(fence.windowMs)||fence.windowMs<1000||fence.windowMs>CORRECTION_DEADLINE_MAX_WINDOW_MS
    ||typeof fence.owner!=='string'||!CORRECTION_WRITER_OWNER.test(fence.owner)||fence.now!==undefined&&typeof fence.now!=='function'))throw Error('Invalid tracked correction binding');
  const wall=fence?.now??Date.now;

  const pending=new Set<Promise<unknown>>();
  const nativeStatements=new WeakMap<object,object>();
  const wrappers=new WeakMap<object,PreparedStatement>();
  const track=<T>(value:T|PromiseLike<T>):Promise<T>=>{
    const actual=Promise.resolve(value);
    pending.add(actual);
    void actual.then(()=>pending.delete(actual),()=>pending.delete(actual));
    return actual;
  };
  const wrap=(native:unknown,read:boolean):PreparedStatement=>{
    if(!native||typeof native!=='object')throw Error('correction_binding_statement_invalid');
    const cached=wrappers.get(native);if(cached)return cached;
    const methods=native as Record<string,unknown>;
    if(typeof methods.bind!=='function')throw Error('correction_binding_statement_invalid');
    const wrapper:Record<string,unknown>={
      bind:(...args:unknown[])=>wrap(Reflect.apply(methods.bind as (...v:unknown[])=>unknown,native,args),read),
    };
    for(const name of['all','run','first','raw']){
      const method=methods[name];
      if(typeof method==='function')wrapper[name]=(...args:unknown[])=>{
        if(fence&&!read)throw Error('correction_binding_unfenced_write');
        return track(Reflect.apply(method,native,args));
      };
    }
    const prepared=Object.freeze(wrapper)as unknown as PreparedStatement;
    nativeStatements.set(prepared,native);wrappers.set(native,prepared);return prepared;
  };
  const binding=Object.freeze({
    prepare:(...args:unknown[])=>wrap(Reflect.apply(original.prepare,original,args),typeof args[0]==='string'&&READ_SQL.test(args[0])),
    batch:(statements:unknown,...args:unknown[])=>{
      if(!Array.isArray(statements))throw Error('correction_binding_statement_invalid');
      const native=Array.from(statements,statement=>{
        if(!statement||typeof statement!=='object')throw Error('correction_binding_statement_invalid');
        const value=nativeStatements.get(statement);if(!value)throw Error('correction_binding_statement_invalid');return value;
      });
      if(!fence)return track(Reflect.apply(original.batch,original,[native,...args]));
      const deadline=wall()+fence.windowMs;
      if(!Number.isSafeInteger(deadline))throw Error('correction_fence_clock_invalid');
      const guard=original.prepare(CORRECTION_FENCE_SQL).bind(deadline,fence.owner);
      // The caller sees its own statements' results; the fence's result proves it ran last.
      return track(Promise.resolve(Reflect.apply(original.batch,original,[[...native,guard],...args])).then(result=>{
        if(!Array.isArray(result)||result.length!==native.length+1)throw Error('correction_fence_receipt_invalid');
        return result.slice(0,native.length);
      }));
    },
  })as unknown as CorrectionBinding;
  const whenIdle=async()=>{
    const deadline=performance.now()+drainMs;
    while(pending.size){
      const left=deadline-performance.now();if(left<=0)throw Error('correction_binding_drain_unknown');
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([
        Promise.allSettled([...pending]),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('correction_binding_drain_unknown')),left);}),
      ]);}finally{clearTimeout(timer);}
    }
  };
  return Object.freeze({binding,whenIdle,status:()=>Object.freeze({pending:pending.size})});
}
