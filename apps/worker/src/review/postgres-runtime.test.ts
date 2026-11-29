import {createServer} from 'node:http';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createPostgresReviewerRuntime} from './postgres-runtime';

// Failure plan: absent/off/invalid gates and swapped/shared credentials must
// create no store; explicit role pairs route strict operations with isolated
// tokens; shutdown drains once. All endpoints below are disposable loopback.
const tokens={batch:'b'.repeat(40),scheduled:'s'.repeat(40)};
const environment={REVIEW_POSTGRES_WRITES:'on',CURSOR_REVIEW_TOKEN:tokens.batch,
  SCHEDULED_REVIEW_TOKEN:tokens.scheduled,
  CURSOR_REVIEW_DATABASE_URL:'postgres://cursor_batch_reviewer:fixture@localhost/review_fixture',
  SCHEDULED_REVIEW_DATABASE_URL:'postgres://grok_second_pass:fixture@localhost/review_fixture'};
const factories=()=>({batch:vi.fn(()=>({call:vi.fn(async(input:unknown)=>({received:input})),close:vi.fn(async()=>{})})),
  scheduled:vi.fn(()=>({call:vi.fn(async(input:unknown)=>({received:input})),close:vi.fn(async()=>{})}))});
afterEach(()=>vi.restoreAllMocks());
describe('explicit PostgreSQL reviewer composition',()=>{
  it('supports native-only OAuth without static bearer tokens and drains events before original pools',async()=>{
    const order:string[]=[],events:any[]=[];
    const make=(role:string)=>({call:vi.fn(),callWire:vi.fn(),callWireAuthorized:vi.fn(async(input:any,serialize:any)=>serialize({protocol:input.protocol,result:{status:'native'}})),close:vi.fn(async()=>{order.push('pool-'+role);})});
    const batch=make('batch'),scheduled=make('scheduled'),stores={batch:vi.fn(()=>batch),scheduled:vi.fn(()=>scheduled)};
    const subject='00000000-0000-4000-8000-000000000001',clientId='00000000-0000-4000-8000-000000000002';
    const verifier=(role:string)=>({verifyBearer:vi.fn(),verifyBearerSession:vi.fn(async()=>({subject,clientId,audience:'https://reviewer.example/internal/mcp/'+role,sessionId:clientId,issuedAt:1791158400,expiresAt:1791162000})),protectedMetadata:{resource:'https://reviewer.example/internal/mcp/'+role,authorization_servers:['https://issuer.example/auth/v1'],scopes_supported:['openid']},requiredScopes:[]});
    const eventFactory=vi.fn((role:string,store:unknown)=>{
      const event={role,store,methods:{listEvents:vi.fn(),subscribe:vi.fn(),unsubscribe:vi.fn()},control:{persistence:'durable' as const,reserveControl:vi.fn(),completeControl:vi.fn()},tick:vi.fn(async()=>{}),close:vi.fn(async()=>{order.push('event-'+role);})};events.push(event);return event;
    });
    const runtime=createPostgresReviewerRuntime({...environment,CURSOR_REVIEW_TOKEN:undefined,SCHEDULED_REVIEW_TOKEN:undefined},stores,{mcp:{origin:'https://reviewer.example',batch:verifier('batch'),scheduled:verifier('scheduled'),events:eventFactory}});
    expect(runtime.status.ready).toBe(true);expect(stores.batch).toHaveBeenCalledTimes(1);expect(stores.scheduled).toHaveBeenCalledTimes(1);
    expect(eventFactory.mock.calls).toEqual([['batch',batch],['scheduled',scheduled]]);expect(events.every(e=>e.tick.mock.calls.length===0)).toBe(true);
    const server=createServer((req,res)=>{void runtime.batch!.handle(req,res);});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{expect((await fetch('http://127.0.0.1:'+(server.address() as {port:number}).port+'/internal/cursor-review',{method:'POST'})).status).toBe(503);}
    finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
    await (runtime as any).mcpEvents.tick();expect(events.every(e=>e.tick.mock.calls.length===1)).toBe(true);
    await runtime.batch!.close();await runtime.scheduled!.close();await runtime.batch!.close();
    expect(batch.close).toHaveBeenCalledTimes(1);expect(scheduled.close).toHaveBeenCalledTimes(1);
    expect(order.indexOf('event-batch')).toBeLessThan(order.indexOf('pool-batch'));expect(order.indexOf('event-scheduled')).toBeLessThan(order.indexOf('pool-scheduled'));
  });
  it('keeps native MCP inert under OFF and validates trusted role resource bindings before stores',()=>{
    const bindings={origin:'https://reviewer.example',batch:{verifyBearer:vi.fn(),verifyBearerSession:vi.fn(),protectedMetadata:{resource:'https://reviewer.example/internal/mcp/batch',authorization_servers:['https://issuer.example/auth/v1'],scopes_supported:['openid']},requiredScopes:[]},
      scheduled:{verifyBearer:vi.fn(),verifyBearerSession:vi.fn(),protectedMetadata:{resource:'https://reviewer.example/internal/mcp/scheduled',authorization_servers:['https://issuer.example/auth/v1'],scopes_supported:['openid']},requiredScopes:[]}};
    const stores=factories();const off=createPostgresReviewerRuntime({...environment,REVIEW_POSTGRES_WRITES:'off'},stores,{mcp:bindings});
    expect(off.mcpBatch).toBeUndefined();expect(off.mcpScheduled).toBeUndefined();expect(stores.batch).not.toHaveBeenCalled();
    const invalid=createPostgresReviewerRuntime(environment,stores,{mcp:{...bindings,scheduled:bindings.batch}});
    expect(invalid.status.ready).toBe(false);expect(stores.batch).not.toHaveBeenCalled();expect(stores.scheduled).not.toHaveBeenCalled();
  });
  it('shares the original two stores between legacy HTTP and native MCP, with one close each',async()=>{
    const calls:unknown[]=[];const order:string[]=[];
    const make=(role:string)=>({call:vi.fn(async(input:unknown)=>{calls.push(input);return {status:'legacy'};}),
      callWire:vi.fn(async(input:any,serialize:any)=>{calls.push(input);return serialize({protocol:input.protocol,result:{status:'native'}});}),close:vi.fn(async()=>{order.push(role);})});
    const batchStore=make('batch'),scheduledStore=make('scheduled'),stores={batch:vi.fn(()=>batchStore),scheduled:vi.fn(()=>scheduledStore)};
    const owner='00000000-0000-4000-8000-000000000001',client='00000000-0000-4000-8000-000000000002';
    Object.assign(batchStore,{callWireAuthorized:batchStore.callWire});Object.assign(scheduledStore,{callWireAuthorized:scheduledStore.callWire});
    const verifier=(role:string)=>({verifyBearer:vi.fn(),verifyBearerSession:vi.fn(async()=>({subject:owner,clientId:client,audience:`https://reviewer.example/internal/mcp/${role}`,sessionId:client,issuedAt:1791158400,expiresAt:1791162000})),
      protectedMetadata:{resource:`https://reviewer.example/internal/mcp/${role}`,authorization_servers:['https://issuer.example/auth/v1'],scopes_supported:['openid']},requiredScopes:[]});
    const runtime=createPostgresReviewerRuntime(environment,stores,{mcp:{origin:'https://reviewer.example',batch:verifier('batch'),scheduled:verifier('scheduled')}});
    expect(stores.batch).toHaveBeenCalledTimes(1);expect(stores.scheduled).toHaveBeenCalledTimes(1);
    const server=createServer(async(req,res)=>{await (req.url==='/internal/cursor-review'?runtime.batch:runtime.mcpBatch)!.handle(req,res);});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as {port:number}).port;
    try{
      const legacy=await fetch(`http://127.0.0.1:${port}/internal/cursor-review`,{method:'POST',headers:{authorization:`Bearer ${tokens.batch}`,'content-type':'application/json'},body:JSON.stringify({protocol:'tsukimi-cursor-review/v1',operation:'capabilities'})});
      expect(legacy.status).toBe(200);
      const native=await fetch(`http://127.0.0.1:${port}/internal/mcp/batch`,{method:'POST',headers:{authorization:'Bearer managed-oauth','content-type':'application/json',accept:'application/json, text/event-stream','MCP-Protocol-Version':'2026-07-28','Mcp-Method':'tools/call','Mcp-Name':'review_capabilities'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'review_capabilities',arguments:{},_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}}}})});
      expect(native.status).toBe(200);expect((await native.json() as any).result.structuredContent.result.status).toBe('native');
      expect(batchStore.call).toHaveBeenCalledTimes(1);expect(batchStore.callWire).toHaveBeenCalledTimes(1);expect(calls).toHaveLength(2);
      await runtime.batch!.close();await runtime.batch!.close();await runtime.scheduled!.close();
      expect(batchStore.close).toHaveBeenCalledTimes(1);expect(scheduledStore.close).toHaveBeenCalledTimes(1);expect(order.sort()).toEqual(['batch','scheduled']);
      expect((await fetch(`http://127.0.0.1:${port}/internal/mcp/batch`,{method:'POST'})).status).toBe(503);
    }finally{await runtime.batch!.close();await runtime.scheduled!.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
  it('does not create a pool under absent, off, malformed or mixed-role settings',()=>{
    for(const env of [{}, {...environment,REVIEW_POSTGRES_WRITES:'off'},
      {...environment,REVIEW_POSTGRES_WRITES:'true'}, {...environment,CURSOR_REVIEW_TOKEN:''},
      {...environment,SCHEDULED_REVIEW_TOKEN:tokens.batch},
      {...environment,CURSOR_REVIEW_DATABASE_URL:environment.SCHEDULED_REVIEW_DATABASE_URL},
      {...environment,SCHEDULED_REVIEW_DATABASE_URL:'postgres://postgres:admin@localhost/review_fixture'},
      {...environment,CURSOR_REVIEW_DATABASE_URL:'postgres://cursor_batch_reviewer:fixture@localhost/review_fixture?options=unsafe'},
      {...environment,NODE_TLS_REJECT_UNAUTHORIZED:'0'}]){
      const stores=factories(),runtime=createPostgresReviewerRuntime(env,stores);
      expect(runtime.batch).toBeUndefined();expect(runtime.scheduled).toBeUndefined();
      expect(runtime.status.ready).toBe(false);expect(stores.batch).not.toHaveBeenCalled();expect(stores.scheduled).not.toHaveBeenCalled();
    }
  });
  it('binds both restricted URLs and report-only mode without using a worker credential',async()=>{
    const stores=factories(),runtime=createPostgresReviewerRuntime({...environment,REVIEW_POSTGRES_WRITES:'report-only',DATABASE_URL:'postgres://postgres:ignored@localhost/app'},stores);
    expect(runtime.status).toEqual({writes:'report-only',ready:true});
    expect(stores.batch).toHaveBeenCalledWith(environment.CURSOR_REVIEW_DATABASE_URL,{mode:'report-only',ready:true});
    expect(stores.scheduled).toHaveBeenCalledWith(environment.SCHEDULED_REVIEW_DATABASE_URL,{mode:'report-only',ready:true});
    await Promise.all([runtime.batch!.close(),runtime.scheduled!.close()]);
    expect(stores.batch.mock.results[0]!.value.close).toHaveBeenCalledTimes(1);
    expect(stores.scheduled.mock.results[0]!.value.close).toHaveBeenCalledTimes(1);
  });
  it('routes real HTTP strict pull/scheduled schemas with isolated authorization and closes admission',async()=>{
    const stores=factories(),runtime=createPostgresReviewerRuntime(environment,stores);
    const server=createServer(async(req,res)=>{const handler=req.url?.startsWith('/internal/cursor-review')?runtime.batch:runtime.scheduled;await handler!.handle(req,res);});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port=(server.address() as {port:number}).port;
    const post=(path:string,token:string,body:unknown)=>fetch(`http://127.0.0.1:${port}${path}`,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
    try{
      const owner='00000000-0000-4000-8000-000000000001';
      const pickup={protocol:'tsukimi-cursor-review/v1',operation:'claim_ready',owner_id:owner};
      expect((await post('/internal/cursor-review',tokens.scheduled,pickup)).status).toBe(401);
      expect((await post('/internal/cursor-review?retry=1',tokens.batch,pickup)).status).toBe(404);
      expect((await post('/internal/cursor-review',tokens.batch,pickup)).status).toBe(200);
      expect((await post('/internal/scheduled-review',tokens.scheduled,{protocol:'tsukimi-scheduled-review/v1',operation:'scope'})).status).toBe(400);
      expect((await post('/internal/scheduled-review',tokens.scheduled,{protocol:'tsukimi-scheduled-review/v1',operation:'scope',run_id:owner})).status).toBe(200);
      expect(stores.batch.mock.results[0]!.value.call).toHaveBeenCalledTimes(1);
      expect(stores.scheduled.mock.results[0]!.value.call).toHaveBeenCalledTimes(1);
      await runtime.batch!.close();
      expect((await post('/internal/cursor-review',tokens.batch,pickup)).status).toBe(503);
      await runtime.batch!.close();expect(stores.batch.mock.results[0]!.value.close).toHaveBeenCalledTimes(1);
    }finally{await runtime.scheduled!.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
});
