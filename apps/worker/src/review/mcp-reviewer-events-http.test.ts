import http from 'node:http';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createReviewerMcpHandler} from './mcp-reviewer-http';
import {ReviewerEventError} from './mcp-reviewer-events';

const VERSION='2026-07-28',role='batch' as const,resource='https://reviewer.example/internal/mcp/batch';
const subject='00000000-0000-4000-8000-000000000001',clientId='00000000-0000-4000-8000-000000000002';
const session={subject,clientId,audience:resource,sessionId:'00000000-0000-4000-8000-000000000003',issuedAt:1791158400,expiresAt:1791162000};
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanups.splice(0))await close();});
const message=(method:string,parameters:Record<string,unknown>={})=>({jsonrpc:'2.0',id:19,method,params:{...parameters,_meta:{'io.modelcontextprotocol/protocolVersion':VERSION,'io.modelcontextprotocol/clientCapabilities':{}}}});
function dependencies(){
  const order:string[]=[];
  const events={listEvents:vi.fn(async()=>{order.push('list');return {events:[{name:'review.pickup_slot'}],nextCursor:null};}),
    subscribe:vi.fn(async()=>{order.push('subscribe');return {id:'review_sub_fixture',refreshBefore:'2026-10-06T00:00:00.000Z',cursor:null,truncated:false};}),
    unsubscribe:vi.fn(async()=>{order.push('unsubscribe');return {};})};
  const control={persistence:'durable' as const,reserveControl:vi.fn(async()=>{order.push('reserve');return 'owned-control-reservation';}),
    completeControl:vi.fn(async()=>{order.push('complete');return true;})};
  const verifier={verifyBearer:vi.fn(async()=>{order.push('verify');return {subject,clientId,audience:resource};}),
    verifyBearerSession:vi.fn(async()=>{order.push('session');return session;}),protectedMetadata:{resource,authorization_servers:['https://issuer.example/auth/v1'],scopes_supported:['openid']},requiredScopes:[]};
  const store={call:vi.fn(),callWire:vi.fn(),callWireAuthorized:vi.fn(),close:vi.fn()};
  return {events,control,verifier,store,order};
}
async function fixture(d=dependencies()){
  const handler=createReviewerMcpHandler({role,resource,...d,now:()=>1791158400000} as any);
  const server=http.createServer((req,res)=>{void handler.handle(req,res);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port;
  cleanups.push(async()=>{await handler.close();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const request=(method:string,params:Record<string,unknown>={},headers:Record<string,string>={})=>fetch(url+'/internal/mcp/batch',{method:'POST',headers:{'content-type':'application/json',accept:'application/json,text/event-stream',authorization:'Bearer owned-fixture','Mcp-Protocol-Version':VERSION,'Mcp-Method':method,...headers},body:JSON.stringify(message(method,params))});
  return {...d,handler,url,request};
}
describe('native MCP event methods and durable control wire accounting',()=>{
  it('refuses partial event activation rather than advertising unsupported capabilities',()=>{
    const d=dependencies();
    for(const missing of ['events','control','session']){
      const config:any={role,resource,...d};if(missing==='session')config.verifier={...d.verifier,verifyBearerSession:undefined};else config[missing]=undefined;
      expect(()=>createReviewerMcpHandler(config)).toThrow('Invalid MCP event composition');
    }
  });
  it('advertises events only for complete dependencies and charges the actual full discovery envelope',async()=>{
    const f=await fixture(),response=await f.request('server/discover'),wire=await response.text();
    expect(JSON.parse(wire).result.capabilities.events).toEqual({});
    expect(f.control.reserveControl).toHaveBeenCalledWith({role,kind:'metadata',maximumResponseBytes:32768});
    expect(f.control.completeControl).toHaveBeenCalledWith({role,reservationId:'owned-control-reservation',responseBytes:Buffer.byteLength(wire)});
    expect(f.order).toEqual(['reserve','session','complete']);expect(f.store.callWire).not.toHaveBeenCalled();
  });
  it('lists the fixed event using a verified private session and omits internal session proof from wire',async()=>{
    const f=await fixture(),response=await f.request('events/list'),wire=await response.text();
    expect(JSON.parse(wire).result).toMatchObject({resultType:'complete',events:[{name:'review.pickup_slot'}],nextCursor:null});
    expect(f.events.listEvents).toHaveBeenCalledWith(session);expect(wire).not.toContain(session.sessionId);
    expect(f.order).toEqual(['reserve','session','list','complete']);
  });
  it('strips only protocol metadata and preserves the exact subscription parameters without logging secrets',async()=>{
    const f=await fixture(),params={name:'review.pickup_slot',arguments:{},delivery:{mode:'webhook',url:'https://callback.example/owned',secret:'whsec_PRIVATE'},cursor:null,ttlMs:86400000};
    const response=await f.request('events/subscribe',params),wire=await response.text();
    expect(f.events.subscribe).toHaveBeenCalledWith(session,params);expect(JSON.parse(wire).result).toMatchObject({id:'review_sub_fixture',truncated:false});
    expect(wire).not.toContain('PRIVATE');expect(f.order).toEqual(['reserve','session','subscribe','complete']);
    expect(f.control.reserveControl).toHaveBeenCalledWith({role,kind:'event',maximumResponseBytes:32768});
  });
  it('unsubscribes without calling product operations or returning fabricated run completion',async()=>{
    const f=await fixture(),params={name:'review.pickup_slot',arguments:{},delivery:{mode:'webhook',url:'https://callback.example/owned'}};
    expect((await f.request('events/unsubscribe',params)).status).toBe(200);expect(f.events.unsubscribe).toHaveBeenCalledWith(session,params);
    expect(f.store.callWire).not.toHaveBeenCalled();expect(f.store.call).not.toHaveBeenCalled();
  });
  it.each(['events/list','events/subscribe','server/discover'])('blocks %s before verifier/coordinator when durable reservation is denied',async method=>{
    const d=dependencies();d.control.reserveControl.mockResolvedValueOnce(undefined as any);const f=await fixture(d);
    expect((await f.request(method)).status).toBe(429);expect(f.verifier.verifyBearer).not.toHaveBeenCalled();expect(f.verifier.verifyBearerSession).not.toHaveBeenCalled();
    expect(f.events.listEvents).not.toHaveBeenCalled();expect(f.events.subscribe).not.toHaveBeenCalled();
  });
  it('fails closed on durable accounting outages without exposing store errors',async()=>{
    const d=dependencies();d.control.reserveControl.mockRejectedValueOnce(new Error('SECRET database URL'));const f=await fixture(d);
    const response=await f.request('events/list');expect(response.status).toBe(503);expect(await response.text()).not.toContain('SECRET');expect(f.events.listEvents).not.toHaveBeenCalled();
  });
  it('never returns a successful subscription receipt when exact control completion is unknown',async()=>{
    const d=dependencies();d.control.completeControl.mockResolvedValueOnce(false);const f=await fixture(d);
    const response=await f.request('events/subscribe'),body=await response.json() as any;
    expect(body.result).toBeUndefined();expect(body.error.message).toContain('review_outcome_unknown');expect(f.events.subscribe).toHaveBeenCalledTimes(1);
  });
  it('uses CallbackEndpointError with a fixed categorized reason and no provider detail',async()=>{
    const d=dependencies();d.events.subscribe.mockRejectedValueOnce(new ReviewerEventError('callback_failed'));const f=await fixture(d);
    const response=await f.request('events/subscribe');expect((await response.json() as any).error).toMatchObject({code:-32015,data:{reason:'challenge_failed'}});
  });
  it('rejects named event headers and malformed event-list parameters before coordinator calls',async()=>{
    const f=await fixture();expect((await f.request('events/subscribe',{}, {'Mcp-Name':'review.pickup_slot'})).status).toBe(400);
    expect((await f.request('events/list',{cursor:'unrecognized'})).status).toBe(400);expect((await f.request('events/list',{arguments:{}})).status).toBe(400);
    expect(f.events.subscribe).not.toHaveBeenCalled();expect(f.events.listEvents).not.toHaveBeenCalled();
  });
  it('charges unauthenticated protected metadata through the same durable ceiling',async()=>{
    const f=await fixture(),response=await fetch(f.url+'/.well-known/oauth-protected-resource/internal/mcp/batch'),wire=await response.text();
    expect(response.status).toBe(200);expect(f.control.reserveControl).toHaveBeenCalledTimes(1);expect(f.control.completeControl.mock.calls[0]).toEqual([{role,reservationId:'owned-control-reservation',responseBytes:Buffer.byteLength(wire)}]);
    expect(f.verifier.verifyBearerSession).not.toHaveBeenCalled();
  });
});
