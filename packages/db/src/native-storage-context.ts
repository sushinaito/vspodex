import {AsyncLocalStorage} from 'node:async_hooks';

interface Scope {value:object;active:boolean;root:{violation?:Error}}
// One store per isolate even when this module is bundled more than once: the
// Workers entry and the OpenNext server bundle each carry their own copy, and
// the request root lives in the former while every reader lives in the latter.
const SCOPES=Symbol.for('@tsukimi/db/native-storage-scopes');
const shared=globalThis as unknown as Record<symbol,AsyncLocalStorage<Scope>|undefined>;
const scopes=shared[SCOPES]??=new AsyncLocalStorage<Scope>();
export class NativeStorageUnavailableError extends Error {
  readonly code='NATIVE_STORAGE_UNAVAILABLE';
  constructor(message:string){super(message);this.name='NativeStorageUnavailableError';}
}
/** Trusted server composition only; no environment/request-data selection. */
export async function withNativeStorageScope<T>(value:object,run:()=>Promise<T>):Promise<T> {
  if(scopes.getStore())throw new NativeStorageUnavailableError('Nested native storage scopes are unavailable');
  const scope:Scope={value,active:true,root:{}};
  return scopes.run(scope,async()=>{
    try {const result=await run();if(scope.root.violation)throw scope.root.violation;return result;}
    finally {scope.active=false;}
  });
}
/** Request root for a streamed response. Rendering continues after the
 * Response object is returned, so the scope stays usable until the body has
 * been fully produced, failed or cancelled; only then does its lifetime end.
 * `onEnd` reports a PostgreSQL access attempted anywhere in the request. */
export async function withNativeStorageResponseScope(value:object,run:()=>Promise<Response>,onEnd?:(violation:Error|undefined)=>void):Promise<Response> {
  if(scopes.getStore())throw new NativeStorageUnavailableError('Nested native storage scopes are unavailable');
  const scope:Scope={value,active:true,root:{}};
  const end=()=>{if(!scope.active)return;scope.active=false;onEnd?.(scope.root.violation);};
  return scopes.run(scope,async()=>{
    let response:Response;
    try {response=await run();} catch(error) {end();throw error;}
    if(scope.root.violation){end();throw scope.root.violation;}
    if(!response.body){end();return response;}
    const reader=response.body.getReader();
    const body=new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const {done,value}=await reader.read();
          if(done){end();controller.close();}else controller.enqueue(value);
        } catch(error) {end();controller.error(error);}
      },
      async cancel(reason) {end();await reader.cancel(reason);},
    });
    return new Response(body,response);
  });
}
export function currentNativeStorageScope():object|undefined {
  const scope=scopes.getStore();
  if(scope?.root.violation)throw scope.root.violation;
  if(scope&&!scope.active)throw new NativeStorageUnavailableError('Native storage request lifetime has ended');
  return scope?.value;
}
/** A separately bounded fill owns its lifetime; it cannot extend sibling work.
 * The caller must apply its finite operation deadline inside this callback. */
export function withNativeStorageWork<T>(run:()=>Promise<T>):Promise<T> {
  const parent=scopes.getStore();if(!parent)return run();
  currentNativeStorageScope();
  const child:Scope={value:parent.value,active:true,root:parent.root};
  return scopes.run(child,async()=>{
    try{const result=await run();if(child.root.violation)throw child.root.violation;return result;}
    finally{child.active=false;}
  });
}
export function assertPostgresStorageAllowed():void {
  const scope=scopes.getStore();if(!scope)return;
  scope.root.violation??=new NativeStorageUnavailableError('PostgreSQL storage is unavailable in a native web request; port this caller explicitly');
  throw scope.root.violation;
}
