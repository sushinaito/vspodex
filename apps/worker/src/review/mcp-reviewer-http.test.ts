import http from 'node:http';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {CursorReportOnly} from './cursor-contracts';
import {createReviewerMcpHandler,type ReviewerMcpControlStore} from './mcp-reviewer-http';

const VERSION='2026-07-28';
const owner='00000000-0000-4000-8000-000000000001';
const batch='00000000-0000-4000-8000-000000000002';
const client='00000000-0000-4000-8000-000000000003';
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanups.splice(0))await close();});
const rpc=(method:string,name?:string,args:unknown={})=>({jsonrpc:'2.0',id:7,method,params:{
  ...(name?{name,arguments:args}:{}),_meta:{'io.modelcontextprotocol/protocolVersion':VERSION,
    'io.modelcontextprotocol/clientCapabilities':{}}}});
async function fixture(role:'batch'|'scheduled'='batch',enabled=true,control?:ReviewerMcpControlStore){
  let now=Date.UTC(2026,9,5),wire='';
  const path=`/internal/mcp/${role}`,resource=`https://reviewer.example${path}`;
  const verifyBearer=vi.fn(async(header:string|undefined)=>{
    if(header!=='Bearer owned-fixture')throw new Error('SECRET bad-token-detail');
    return {subject:owner,clientId:client,audience:resource};
  });
  const callWire=vi.fn(async(_input:unknown,serialize:(response:{protocol:string;result:unknown})=>string)=>{
    wire=serialize({protocol:role==='batch'?'tsukimi-cursor-review/v1':'tsukimi-scheduled-review/v1',result:{status:'applied',changed:1,label:'猫'}});
    return wire;
  });
  const store={call:vi.fn(async()=>{throw new Error('legacy call forbidden');}),callWire,close:vi.fn(async()=>{})};
  const verifier={verifyBearer,protectedMetadata:{resource,authorization_servers:['https://issuer.example/auth/v1'],scopes_supported:['openid']},requiredScopes:[]};
  const session={subject:owner,clientId:client,audience:resource,sessionId:batch,issuedAt:Math.floor(now/1000)-1,expiresAt:Math.floor(now/1000)+3599};
  const verifyBearerSession=vi.fn(async(header:string|undefined)=>{if(header!=='Bearer owned-fixture')throw new Error('SECRET bad-token-detail');return session;});
  const callWireAuthorized=vi.fn(async(input:unknown,serialize:(response:{protocol:string;result:unknown})=>string,_session:unknown)=>callWire(input,serialize));
  const sessionVerifier=Object.assign(verifier,{verifyBearerSession}),sessionStore=Object.assign(store,{callWireAuthorized});
  const handler=createReviewerMcpHandler({role,resource,verifier:enabled?sessionVerifier:undefined,store:enabled?sessionStore:undefined,now:()=>now,
    ...(control?{control,events:{listEvents:async()=>({events:[]}),subscribe:async()=>({}),unsubscribe:async()=>({})}}:{})});
  const server=http.createServer((req,res)=>{void handler.handle(req,res);});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const url=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  cleanups.push(async()=>{await handler.close();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const request=(body:any,headers:Record<string,string>={},requestPath=path)=>fetch(url+requestPath,{method:'POST',
    headers:{authorization:'Bearer owned-fixture','content-type':'application/json',accept:'application/json, text/event-stream',
      'MCP-Protocol-Version':VERSION,'Mcp-Method':body.method,...(body.params?.name?{'Mcp-Name':body.params.name}:{}),...headers},body:JSON.stringify(body)});
  return {handler,request,callWire,callWireAuthorized,verifyBearer,verifyBearerSession,session,store:sessionStore,verifier:sessionVerifier,url,path,resource,getWire:()=>wire,advance:(ms:number)=>{now+=ms;}};
}
describe('native cloud reviewer MCP2026 transport',()=>{
  it('requires authoritative native session admission for product tools instead of legacy wire calls',async()=>{
    const f=await fixture();f.store.callWire=vi.fn(async()=>{throw new Error('legacy wire must not be used');});
    const response=await f.request(rpc('tools/call','review_capabilities'));
    expect(response.status).toBe(200);expect((await response.json() as any).result.isError).toBeUndefined();
    expect(f.verifyBearerSession).toHaveBeenCalledTimes(1);expect(f.verifyBearer).not.toHaveBeenCalled();
    expect(f.callWireAuthorized).toHaveBeenCalledWith(expect.objectContaining({operation:'capabilities'}),expect.any(Function),f.session);
    expect(f.store.callWire).not.toHaveBeenCalled();
  });
  it('keeps principal-only verifiers and legacy-only stores disabled',async()=>{
    const f=await fixture();
    for(const missing of ['verifier','store']){
      const verifier={...f.verifier},store={...f.store};
      if(missing==='verifier')delete (verifier as any).verifyBearerSession;
      else delete (store as any).callWireAuthorized;
      const handler=createReviewerMcpHandler({role:'batch',resource:f.resource,verifier,store});
      const server=http.createServer((req,res)=>{void handler.handle(req,res);});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
      try{const response=await fetch('http://127.0.0.1:'+(server.address() as {port:number}).port+f.path,{method:'POST'});expect(response.status).toBe(503);}
      finally{await handler.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
    }
    expect(f.callWireAuthorized).not.toHaveBeenCalled();
  });
  it('is inert until a resource-bound verifier and shared store are supplied',async()=>{
    const f=await fixture('batch',false);
    expect((await f.request(rpc('tools/call','review_capabilities'))).status).toBe(503);
    expect(f.callWire).not.toHaveBeenCalled();expect(f.verifyBearer).not.toHaveBeenCalled();
  });
  it('publishes only its configured resource metadata and challenges missing OAuth without leaking credentials',async()=>{
    const f=await fixture();
    const metadata=await fetch(f.url+'/.well-known/oauth-protected-resource'+f.path);
    expect(metadata.status).toBe(200);expect(await metadata.json()).toMatchObject({resource:f.resource,authorization_servers:['https://issuer.example/auth/v1']});
    const denied=await f.request(rpc('tools/list'),{authorization:'Bearer wrong'});
    expect(denied.status).toBe(401);expect(denied.headers.get('www-authenticate')).toContain(`resource_metadata="https://reviewer.example/.well-known/oauth-protected-resource${f.path}"`);
    expect(await denied.text()).not.toMatch(/SECRET|bad-token|wrong/);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('drains admitted protected-resource GET reservation and exact completion before close without closing its shared store',async()=>{
    let reserveStarted!:()=>void,completeStarted!:()=>void,releaseReserve!:()=>void,releaseComplete!:()=>void;
    const reserved=new Promise<void>(resolve=>{reserveStarted=resolve;}),completed=new Promise<void>(resolve=>{completeStarted=resolve;});
    const reserveHold=new Promise<void>(resolve=>{releaseReserve=resolve;}),completeHold=new Promise<void>(resolve=>{releaseComplete=resolve;});
    const control:ReviewerMcpControlStore={persistence:'durable',reserveControl:vi.fn(async()=>{reserveStarted();await reserveHold;return owner;}),
      completeControl:vi.fn(async()=>{completeStarted();await completeHold;return true;})};
    const f=await fixture('batch',true,control),path='/.well-known/oauth-protected-resource'+f.path;
    const first=fetch(f.url+path);await reserved;
    let closed=false;const closing=f.handler.close().then(()=>{closed=true;});
    try{
      await new Promise(resolve=>setImmediate(resolve));expect(closed).toBe(false);
      expect((await fetch(f.url+path)).status).toBe(503);expect((await f.request(rpc('tools/list'))).status).toBe(503);
      releaseReserve();await completed;expect(closed).toBe(false);
      releaseComplete();const response=await first,wire=await response.text();await closing;
      expect(response.status).toBe(200);expect(JSON.parse(wire)).toEqual(f.verifier.protectedMetadata);expect(closed).toBe(true);
      expect(control.reserveControl).toHaveBeenCalledTimes(1);expect(control.completeControl).toHaveBeenCalledTimes(1);
      expect(control.completeControl).toHaveBeenCalledWith({role:'batch',reservationId:owner,responseBytes:Buffer.byteLength(wire)});
      expect(f.store.close).not.toHaveBeenCalled();expect(f.verifyBearerSession).not.toHaveBeenCalled();expect(f.callWire).not.toHaveBeenCalled();
    }finally{releaseReserve();releaseComplete();await first;await closing;}
  });
  it.each(['reserve','complete'] as const)('keeps timed-out %s control work in the shutdown drain until its actual settlement',async phase=>{
    let started!:()=>void,release!:()=>void,begunCount=0;
    const begun=new Promise<void>(resolve=>{started=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
    const control:ReviewerMcpControlStore={persistence:'durable',reserveControl:vi.fn(async()=>{
      if(phase==='reserve'){if(++begunCount===2)started();await held;throw new Error('SECRET late reservation failure');}return owner;
    }),completeControl:vi.fn(async()=>{if(phase==='complete'){if(++begunCount===2)started();await held;}return true;})};
    const f=await fixture('batch',true,control),path='/.well-known/oauth-protected-resource'+f.path;
    const requests=[fetch(f.url+path),fetch(f.url+path)];await begun;const [response,second]=await Promise.all(requests),wire=await response!.text();
    expect(response!.status).toBe(503);expect(second!.status).toBe(503);expect(await second!.text()).toBe(wire);expect(wire).not.toContain('SECRET');
    if(phase==='reserve')expect(JSON.parse(wire)).toEqual({error:'mcp_control_unavailable'});
    else expect(JSON.parse(wire).error.message).toContain('review_outcome_unknown');
    let closed=false,closing:Promise<void>|undefined;
    try{
      expect((await fetch(f.url+path)).status).toBe(429);
      closing=f.handler.close().then(()=>{closed=true;});
      await new Promise(resolve=>setImmediate(resolve));expect(closed).toBe(false);
      expect((await fetch(f.url+path)).status).toBe(503);
      release();await closing;expect(closed).toBe(true);
      expect(control.reserveControl).toHaveBeenCalledTimes(2);expect(control.completeControl).toHaveBeenCalledTimes(phase==='complete'?2:0);
      expect(f.store.close).not.toHaveBeenCalled();expect(f.verifyBearerSession).not.toHaveBeenCalled();expect(f.callWire).not.toHaveBeenCalled();
    }finally{release();await closing;}
  },12000);
  it('bounds protected-resource GET admission at two without consuming the two existing POST slots',async()=>{
    let begun=0,started!:()=>void;const bothBegun=new Promise<void>(resolve=>{started=resolve;});
    const metadataReleases:(()=>void)[]=[],operationReleases:(()=>void)[]=[];
    const control:ReviewerMcpControlStore={persistence:'durable',reserveControl:vi.fn(async()=>{
      if(++begun<=2)await new Promise<void>(resolve=>{metadataReleases.push(resolve);if(begun===2)started();});return owner;
    }),completeControl:vi.fn(async()=>true)};
    const f=await fixture('batch',true,control),path='/.well-known/oauth-protected-resource'+f.path;
    const metadata=[fetch(f.url+path),fetch(f.url+path)];await bothBegun;
    const operations:ReturnType<typeof f.request>[]=[];
    try{
      const limited=await fetch(f.url+path);expect(limited.status).toBe(429);expect(limited.headers.get('retry-after')).toBe('1');
      expect(await limited.json()).toEqual({error:'review_busy; defer'});expect(control.reserveControl).toHaveBeenCalledTimes(2);
      let operationStarted!:()=>void;const bothOperations=new Promise<void>(resolve=>{operationStarted=resolve;});
      f.callWire.mockImplementation(async(_input,serialize)=>{await new Promise<void>(resolve=>{operationReleases.push(resolve);if(operationReleases.length===2)operationStarted();});return serialize({protocol:'tsukimi-cursor-review/v1',result:{status:'ok'}});});
      operations.push(f.request(rpc('tools/call','review_capabilities')),f.request(rpc('tools/call','review_capabilities')));await bothOperations;
      expect((await f.request(rpc('tools/call','review_capabilities'))).status).toBe(429);expect(f.callWire).toHaveBeenCalledTimes(2);
      operationReleases.forEach(resolve=>resolve());metadataReleases.forEach(resolve=>resolve());
      for(const response of await Promise.all([...metadata,...operations]))expect(response.status).toBe(200);
      expect(control.completeControl).toHaveBeenCalledTimes(2);
      expect((await fetch(f.url+path)).status).toBe(200);expect(control.reserveControl).toHaveBeenCalledTimes(3);
    }finally{metadataReleases.forEach(resolve=>resolve());operationReleases.forEach(resolve=>resolve());await Promise.all([...metadata,...operations]);}
  });
  it('rejects browser origins, wrong paths, sessions, GET and non-JSON before reviewer work',async()=>{
    const f=await fixture();
    expect((await f.request(rpc('tools/list'),{origin:'https://attacker.example'})).status).toBe(403);
    expect((await f.request(rpc('tools/list'),{},'/internal/mcp/scheduled')).status).toBe(404);
    expect((await f.request(rpc('tools/list'),{'Mcp-Session-Id':'old-session'})).status).toBe(400);
    expect((await fetch(f.url+f.path,{headers:{authorization:'Bearer owned-fixture'}})).status).toBe(405);
    expect((await f.request(rpc('tools/list'),{'content-type':'text/plain'})).status).toBe(415);
    expect(f.callWire).not.toHaveBeenCalled();
  });
  it('discovers current stateless tools without initialize, sessions or unimplemented event promises',async()=>{
    const f=await fixture();const result=(await (await f.request(rpc('server/discover'))).json() as any).result;
    expect(result).toMatchObject({resultType:'complete',supportedVersions:[VERSION],capabilities:{tools:{}},ttlMs:0,cacheScope:'private',
      _meta:{'io.modelcontextprotocol/serverInfo':{name:'tsukimi-reviewer-batch'}}});
    expect(result.serverInfo).toBeUndefined();expect(result.capabilities.events).toBeUndefined();
    expect((await (await f.request(rpc('initialize'))).json() as any).error.code).toBe(-32601);
    expect(f.callWire).not.toHaveBeenCalled();
  });
  it.each([
    ['MCP-Protocol-Version',''],['MCP-Protocol-Version','2025-11-25'],['Mcp-Method',''],['Mcp-Method','tools/list'],['Mcp-Name',''],['Mcp-Name','review_finish'],
  ])('rejects missing or mismatched %s=%s before store access',async(header,value)=>{
    const f=await fixture();const res=await f.request(rpc('tools/call','review_capabilities'),{[header]:value});
    expect(res.status).toBe(400);expect((await res.json() as any).error.code).toBe(-32020);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('requires protocol metadata, permits omitted clientInfo and rejects malformed clientInfo/capabilities',async()=>{
    const f=await fixture();
    const missing=rpc('tools/list');delete (missing.params._meta as any)['io.modelcontextprotocol/protocolVersion'];
    expect((await f.request(missing)).status).toBe(400);
    const wrong=rpc('tools/list');(wrong.params._meta as any)['io.modelcontextprotocol/clientInfo']={name:7,version:'1'};
    expect((await f.request(wrong)).status).toBe(400);
    const badCaps=rpc('tools/list');(badCaps.params._meta as any)['io.modelcontextprotocol/clientCapabilities']='tools';
    expect((await f.request(badCaps)).status).toBe(400);
    expect((await f.request(rpc('tools/list'))).status).toBe(200);expect(f.callWire).not.toHaveBeenCalled();
  });
  it.each(['*/*','application/json','text/event-stream','application/json, text/event-stream;q=0'])('requires both usable MCP Accept types: %s',async accept=>{
    const f=await fixture();expect((await f.request(rpc('tools/list'),{accept})).status).toBe(406);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('omits an unreadable error ID and reports unsupported body versions with supported versions',async()=>{
    const f=await fixture();const invalid=await f.request({...rpc('tools/list'),id:null});
    expect((await invalid.json() as any).id).toBeUndefined();
    const body=rpc('tools/list');body.params._meta['io.modelcontextprotocol/protocolVersion']='2025-11-25';
    const unsupported=await f.request(body,{'MCP-Protocol-Version':'2025-11-25'});
    expect(unsupported.status).toBe(400);expect((await unsupported.json() as any).error).toMatchObject({code:-32022,data:{supported:[VERSION],requested:'2025-11-25'}});
  });
  it('accepts an empty first-page cursor and rejects unknown cursors without fetching data',async()=>{
    const f=await fixture();const first=rpc('tools/list');(first.params as any).cursor='';
    expect((await f.request(first)).status).toBe(200);
    const unknown=rpc('tools/list');(unknown.params as any).cursor='not-issued';
    expect((await (await f.request(unknown)).json() as any).error.code).toBe(-32602);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('rejects an explicitly null argument object rather than invoking capabilities',async()=>{
    const f=await fixture();const response=await f.request(rpc('tools/call','review_capabilities',null));
    expect((await response.json() as any).error.code).toBe(-32602);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('decodes a bounded canonical UTF8 Mcp-Name sentinel before comparing the body',async()=>{
    const f=await fixture();const encoded='=?base64?'+Buffer.from('review_scope').toString('base64')+'?=';
    expect((await f.request(rpc('tools/call','review_scope',{batch_id:batch,owner_id:owner}),{'Mcp-Name':encoded})).status).toBe(200);
    expect(f.callWire).toHaveBeenCalledTimes(1);
    for(const header of ['=?base64?/w==?=','=?base64?cmV2aWV3X3Njb3Bl!?=','=?base64?cmV2aWV3X2ZpbmlzaA==?=']){
      expect((await (await f.request(rpc('tools/call','review_scope',{batch_id:batch,owner_id:owner}),{'Mcp-Name':header})).json() as any).error.code).toBe(-32020);
    }
    expect(f.callWire).toHaveBeenCalledTimes(1);
  });
  it('returns method-not-found for correctly mirrored unsupported named methods',async()=>{
    const f=await fixture();const body=rpc('resources/read');(body.params as any).uri='reviewer://private/runtime';
    const response=await f.request(body,{'Mcp-Name':'reviewer://private/runtime'});
    expect(response.status).toBe(404);expect((await response.json() as any).error.code).toBe(-32601);expect(f.callWire).not.toHaveBeenCalled();
  });
  it.each([{elicitation:7},{extensions:[]},{sampling:null}])('rejects malformed known clientCapabilities %s',async capabilities=>{
    const f=await fixture();const body=rpc('tools/call','review_capabilities');(body.params._meta as any)['io.modelcontextprotocol/clientCapabilities']=capabilities;
    expect((await f.request(body)).status).toBe(400);expect(f.callWire).not.toHaveBeenCalled();
  });
  it.each([{elicitation:{form:true}},{sampling:{tools:[]}}, {extensions:{unnamespaced:{}}},{experimental:{feature:7}}])('rejects malformed known nested capabilities %s',async capabilities=>{
    const f=await fixture();const body=rpc('tools/call','review_capabilities');(body.params._meta as any)['io.modelcontextprotocol/clientCapabilities']=capabilities;
    expect((await f.request(body)).status).toBe(400);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('retains extensible valid capabilities and metadata without treating them as permission',async()=>{
    const f=await fixture();const body=rpc('tools/call','review_capabilities');
    (body.params._meta as any)['io.modelcontextprotocol/clientCapabilities']={elicitation:{},roots:{},sampling:{context:{},tools:{}},experimental:{plain:{}},extensions:{'io.example/settings':{nested:{ok:true}}},future:true};
    (body.params._meta as any)['openai/locale']='ja-JP';(body.params._meta as any).progressToken=0;
    expect((await f.request(body)).status).toBe(200);expect(f.callWire).toHaveBeenCalledTimes(1);
  });
  it.each([['io.modelcontextprotocol/logLevel','verbose'],['io.modelcontextprotocol/logLevel',['info']],['progressToken',{}],['io.modelcontextprotocol/clientInfo',{name:'client',version:'1',icons:[{src:'https://example/icon',theme:'pink'}]}]])('rejects malformed typed metadata %s',async(key,value)=>{
    const f=await fixture();const body=rpc('tools/call','review_capabilities');(body.params._meta as any)[key as string]=value;
    expect((await f.request(body)).status).toBe(400);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('permits internal header-safe whitespace on a correctly mirrored unsupported prompt name',async()=>{
    const f=await fixture();const body=rpc('prompts/get','Hello World');
    const response=await f.request(body);expect(response.status).toBe(404);expect((await response.json() as any).error.code).toBe(-32601);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('retains all original operations, strict role schemas and accurate mutation annotations',async()=>{
    const f=await fixture();const scheduled=await fixture('scheduled');
    const tools=(await (await f.request(rpc('tools/list'))).json() as any).result.tools;
    const scheduledTools=(await (await scheduled.request(rpc('tools/list'))).json() as any).result.tools;
    const common=['capabilities','scope','read','lookup_identities','find_collaborators','mutate','classification','create_event','upsert_twitch'].map(x=>'review_'+x);
    expect(tools.map((x:any)=>x.name).sort()).toEqual([...common,'review_claim_ready','review_finish'].sort());
    expect(scheduledTools.map((x:any)=>x.name).sort()).toEqual(common.sort());
    expect(tools.every((x:any)=>x.inputSchema.type==='object'&&x.inputSchema.additionalProperties===false)).toBe(true);
    const read=tools.find((x:any)=>x.name==='review_read');expect(read.inputSchema.required).toEqual(expect.arrayContaining(['batch_id','owner_id','query']));
    expect(read.inputSchema.properties.query.properties.limit.maximum).toBe(64);
    expect(read.annotations.readOnlyHint).toBe(true);
    expect(tools.find((x:any)=>x.name==='review_mutate').annotations).toMatchObject({readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false});
    expect(tools.find((x:any)=>x.name==='review_claim_ready').annotations.readOnlyHint).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(32768);
  });
  it.each([
    ['execute_sql',{query:'delete from public.stream'}],['review_capabilities',{protocol:'tsukimi-scheduled-review/v1'}],
    ['review_claim_ready',{owner_id:owner,operation:'finish'}],['review_scope',{batch_id:batch}],
    ['review_read',{batch_id:batch,owner_id:owner,query:{table:'stream',columns:['id'],where:[{column:'id',op:'eq',value:batch}],limit:65}}],
  ])('rejects invalid tool %s and parameters before admission',async(name,args)=>{
    const f=await fixture();const res=await f.request(rpc('tools/call',name,args));
    expect((await res.json() as any).error.code).toBe(-32602);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('binds each accepted operation to its original role protocol and sends exact precommit-charged UTF8 wire once',async()=>{
    const f=await fixture();const response=await f.request(rpc('tools/call','review_scope',{batch_id:batch,owner_id:owner}));
    const actual=await response.text();expect(actual).toBe(f.getWire());
    expect(JSON.parse(actual)).toMatchObject({jsonrpc:'2.0',id:7,result:{resultType:'complete',structuredContent:{protocol:'tsukimi-cursor-review/v1',result:{label:'猫'}}}});
    expect(f.callWire).toHaveBeenCalledTimes(1);expect(f.callWire.mock.calls[0]![0]).toEqual({protocol:'tsukimi-cursor-review/v1',operation:'scope',batch_id:batch,owner_id:owner});
    expect(f.store.call).not.toHaveBeenCalled();
    const s=await fixture('scheduled');await s.request(rpc('tools/call','review_scope',{run_id:owner}));
    expect(s.callWire.mock.calls[0]![0]).toEqual({protocol:'tsukimi-scheduled-review/v1',operation:'scope',run_id:owner});
    expect((await (await s.request(rpc('tools/call','review_claim_ready',{owner_id:owner}))).json() as any).error.code).toBe(-32602);
  });
  it('preserves sanitized unknown outcomes and report-only refusals without replay or invented finish',async()=>{
    const f=await fixture();f.callWire.mockRejectedValueOnce(new Error('SECRET database URL'));
    const unknown=await f.request(rpc('tools/call','review_claim_ready',{owner_id:owner}));const body=await unknown.text();
    expect(body).not.toContain('SECRET');expect(JSON.parse(body).result).toMatchObject({resultType:'complete',isError:true});
    expect(body).toContain('review_outcome_unknown');expect(f.callWire).toHaveBeenCalledTimes(1);
    f.callWire.mockRejectedValueOnce(new CursorReportOnly());
    expect((await (await f.request(rpc('tools/call','review_finish',{batch_id:batch,owner_id:owner,succeeded:true}))).json() as any).result).toMatchObject({isError:true,content:[{type:'text',text:'review_report_only'}]});
    expect(f.callWire).toHaveBeenCalledTimes(2);
  });
  it('bounds metadata per UTC day without SQL and resets at midnight',async()=>{
    const f=await fixture();for(let i=0;i<256;i++)expect((await f.request(rpc('server/discover'))).status).toBe(200);
    const limited=await f.request(rpc('tools/list'));expect(limited.status).toBe(429);expect(limited.headers.get('retry-after')).toBe('86400');
    f.advance(86400000);expect((await f.request(rpc('tools/list'))).status).toBe(200);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('rejects nonfinite IDs, notification/batch bodies, oversized data and malformed UTF8',async()=>{
    const f=await fixture();
    for(const body of [{...rpc('tools/list'),id:null},{...rpc('tools/list'),id:9007199254740992},[rpc('tools/list')],{...rpc('tools/list'),id:undefined}])
      expect((await f.request(body)).status).toBe(400);
    expect((await f.request(rpc('tools/call','review_capabilities',{x:'a'.repeat(1048576+16384)}))).status).toBe(413);
    const bad=await fetch(f.url+f.path,{method:'POST',headers:{authorization:'Bearer owned-fixture','content-type':'application/json',accept:'application/json, text/event-stream'},body:new Uint8Array([0xff,0xfe])});
    expect(bad.status).toBe(400);expect(f.callWire).not.toHaveBeenCalled();
  });
  it('allows two operations, refuses a third and drains without closing shared pools',async()=>{
    const f=await fixture();const releases:(()=>void)[]=[];let begun=0;
    f.callWire.mockImplementation(async(_input,serialize)=>{begun++;await new Promise<void>(resolve=>{releases.push(resolve);});return serialize({protocol:'tsukimi-cursor-review/v1',result:{status:'ok'}});});
    const first=f.request(rpc('tools/call','review_capabilities')),second=f.request(rpc('tools/call','review_capabilities'));
    const deadline=Date.now()+1000;while(begun<2&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,1));
    expect(begun).toBe(2);expect((await f.request(rpc('tools/list'))).status).toBe(429);
    const closing=f.handler.close();expect((await f.request(rpc('tools/list'))).status).toBe(503);
    releases.forEach(resolve=>resolve());expect((await first).status).toBe(200);expect((await second).status).toBe(200);await closing;expect(f.store.close).not.toHaveBeenCalled();
  });
});
