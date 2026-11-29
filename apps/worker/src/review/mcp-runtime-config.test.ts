import {beforeEach,describe,expect,it,vi} from 'vitest';
import {createNativeMcpIntegration} from './mcp-runtime-config';
import type {PostgresReviewerAuthorizedStore} from './postgres-store';
import {createPostgresReviewerRuntime} from './postgres-runtime';
const factory=vi.hoisted(()=>({verifier:vi.fn(),store:vi.fn(),coordinator:vi.fn(),ticker:vi.fn()}));
vi.mock('./mcp-oauth',()=>({createMcpOAuthVerifier:factory.verifier}));
vi.mock('./mcp-event-postgres-store',()=>({createPostgresReviewerEventStore:factory.store}));
vi.mock('./mcp-reviewer-events',()=>({createReviewerEventCoordinator:factory.coordinator}));
vi.mock('./mcp-reviewer-event-ticker',()=>({createReviewerEventTicker:factory.ticker}));
const subject='11111111-1111-4111-8111-111111111111',batch='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',scheduled='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const issuer='https://projectrefplaceholdr.supabase.co/auth/v1',origin='https://reviewer.example.test';
const source={commit:'a'.repeat(40),runtimeManifestSha256:'9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279',bootstrapSha256:'c'.repeat(64)};
const key=Buffer.alloc(32,123).toString('base64');
const env=()=>({REVIEW_MCP_EVENTS:'on',REVIEW_MCP_ORIGIN:origin,REVIEW_MCP_OWNER_SUB:subject,REVIEW_MCP_BATCH_CLIENT_ID:batch,REVIEW_MCP_SCHEDULED_CLIENT_ID:scheduled,REVIEW_MCP_EVENT_KEY_ID:'owned-fixture-v1',REVIEW_MCP_EVENT_KEY:key});
beforeEach(()=>{
 vi.clearAllMocks();factory.verifier.mockImplementation(config=>({protectedMetadata:{resource:config.resource,authorization_servers:[config.issuer],scopes_supported:['openid']},requiredScopes:config.requiredScopes,verifyBearer:vi.fn(),verifyBearerSession:vi.fn()}));
 factory.store.mockImplementation(()=>({persistence:'durable',reserveControl:vi.fn(),completeControl:vi.fn(),authorize:vi.fn()}));
 factory.coordinator.mockImplementation(()=>({listEvents:vi.fn(),subscribe:vi.fn(),unsubscribe:vi.fn(),deliverCurrentSlot:vi.fn(),close:vi.fn(async()=>{})}));
 factory.ticker.mockImplementation(()=>({tick:vi.fn(),close:vi.fn()}));
});
describe('default-off native reviewer composition',()=>{
 it.each([undefined,'','off'])('off %s touches no source/config/verifier/store/ticker',flag=>{
  const sourceFactory=vi.fn(()=>{throw Error('must not read');}),environment:Record<string,string|undefined>={REVIEW_MCP_EVENTS:flag};
  for(const name of ['REVIEW_MCP_ORIGIN','REVIEW_MCP_EVENT_KEY','DATABASE_URL'])Object.defineProperty(environment,name,{get(){throw Error('must not read');}});
  expect(createNativeMcpIntegration(environment,sourceFactory)).toEqual({status:'off'});expect(sourceFactory).not.toHaveBeenCalled();
  for(const method of Object.values(factory))expect(method).not.toHaveBeenCalled();
 });
 it.each(['true','report-only','ON','unknown'])('unknown flag %s is invalid and inert',flag=>{
  const read=vi.fn(()=>source);expect(createNativeMcpIntegration({...env(),REVIEW_MCP_EVENTS:flag},read)).toEqual({status:'invalid'});expect(read).not.toHaveBeenCalled();expect(factory.verifier).not.toHaveBeenCalled();
 });
 it.each(['REVIEW_MCP_ORIGIN','REVIEW_MCP_OWNER_SUB','REVIEW_MCP_BATCH_CLIENT_ID','REVIEW_MCP_SCHEDULED_CLIENT_ID','REVIEW_MCP_EVENT_KEY_ID','REVIEW_MCP_EVENT_KEY'])('missing %s rejects before source or verifier',name=>{
  const environment:Record<string,string|undefined>=env();delete environment[name];const read=vi.fn(()=>source);
  expect(createNativeMcpIntegration(environment,read)).toEqual({status:'invalid'});expect(read).not.toHaveBeenCalled();expect(factory.verifier).not.toHaveBeenCalled();
 });
 it.each(['http://reviewer.example.test','https://reviewer.example.test/','https://reviewer.example.test/path','https://reviewer.example.test:443','https://user:pass@reviewer.example.test','https://reviewer.example.test?secret','https://reviewer.example.test#secret'])('rejects noncanonical HTTPS origin %s',value=>{
  expect(createNativeMcpIntegration({...env(),REVIEW_MCP_ORIGIN:value},()=>source)).toEqual({status:'invalid'});expect(factory.verifier).not.toHaveBeenCalled();
 });
 it('rejects duplicate/malformed clients, owner and invalid/canonical-zero keys without leaking them',()=>{
  for(const change of [{REVIEW_MCP_BATCH_CLIENT_ID:scheduled},{REVIEW_MCP_OWNER_SUB:'SECRET-owner'},{REVIEW_MCP_SCHEDULED_CLIENT_ID:scheduled.toUpperCase()},{REVIEW_MCP_EVENT_KEY_ID:'secret key'},{REVIEW_MCP_EVENT_KEY:key+'='},{REVIEW_MCP_EVENT_KEY:Buffer.alloc(31,1).toString('base64')},{REVIEW_MCP_EVENT_KEY:Buffer.alloc(32).toString('base64')},{NODE_TLS_REJECT_UNAUTHORIZED:'0'}]){
   expect(createNativeMcpIntegration({...env(),...change},()=>source)).toEqual({status:'invalid'});
  }expect(factory.verifier).not.toHaveBeenCalled();
 });
 it('requires the exact frozen source identity and sanitizes source/verifier exceptions',()=>{
  for(const value of [{...source,commit:'wrong'},{...source,runtimeManifestSha256:'d'.repeat(64)},{...source,bootstrapSha256:'SECRET'},{...source,extra:'bad'}])expect(createNativeMcpIntegration(env(),()=>value)).toEqual({status:'invalid'});
  expect(createNativeMcpIntegration(env(),()=>{throw Error('SECRET/native/path');})).toEqual({status:'invalid'});
  factory.verifier.mockImplementation(()=>{throw Error('SECRET/JWKS');});expect(createNativeMcpIntegration(env(),()=>source)).toEqual({status:'invalid'});
 });
 it('constructs fixed private-role verifiers without reading raw DB or static token fallbacks',()=>{
  const environment:Record<string,string|undefined>=env(),read=vi.fn(()=>source);
  for(const name of ['DATABASE_URL','CURSOR_REVIEW_DATABASE_URL','SCHEDULED_REVIEW_DATABASE_URL','CURSOR_REVIEW_TOKEN','SCHEDULED_REVIEW_TOKEN','REVIEW_MCP_ISSUER'])Object.defineProperty(environment,name,{get(){throw Error('sensitive read forbidden');}});
  const result=createNativeMcpIntegration(environment,read);expect(result.status).toBe('on');expect(read).toHaveBeenCalledTimes(1);
  expect(factory.verifier.mock.calls.map(([config])=>config)).toEqual([
   {issuer,jwksUrl:issuer+'/.well-known/jwks.json',resource:origin+'/internal/mcp/batch',ownerSub:subject,clientId:batch,requiredScopes:[],expectedTokenRole:'review_mcp_batch_auth'},
   {issuer,jwksUrl:issuer+'/.well-known/jwks.json',resource:origin+'/internal/mcp/scheduled',ownerSub:subject,clientId:scheduled,requiredScopes:[],expectedTokenRole:'review_mcp_scheduled_auth'}]);
  expect(JSON.stringify(result)).not.toContain(key);expect(factory.store).not.toHaveBeenCalled();expect(factory.ticker).not.toHaveBeenCalled();
 });
 it('wires both role events to their supplied existing store and snapshotted source without opening or closing a pool',async()=>{
  const environment=env(),mutable={...source},result=createNativeMcpIntegration(environment,()=>mutable);if(result.status!=='on'||!result.mcp)throw Error('expected on');
  environment.REVIEW_MCP_EVENT_KEY=Buffer.alloc(32,9).toString('base64');mutable.commit='f'.repeat(40);
  const existing={controlTransaction:vi.fn(),callWireAuthorized:vi.fn(),close:vi.fn()} as unknown as PostgresReviewerAuthorizedStore;
  for(const role of ['batch','scheduled'] as const){
   const events=result.mcp.events!(role,existing);expect(factory.store).toHaveBeenLastCalledWith({role,store:existing,keyId:'owned-fixture-v1',encryptionKey:Buffer.alloc(32,123)});
   expect(factory.coordinator).toHaveBeenLastCalledWith(expect.objectContaining({role,identity:{subject,clientId:role==='batch'?batch:scheduled,audience:origin+'/internal/mcp/'+role},source}));
   expect(factory.ticker).toHaveBeenLastCalledWith({role,coordinator:factory.coordinator.mock.results.at(-1)!.value,control:factory.store.mock.results.at(-1)!.value});
   expect(events.methods).toBe(factory.coordinator.mock.results.at(-1)!.value);expect(events.control).toBe(factory.store.mock.results.at(-1)!.value);await events.tick();await events.close();
  }
  expect(existing.close).not.toHaveBeenCalled();expect(existing.controlTransaction).not.toHaveBeenCalled();
 });
 it('starts both shutdown fences and keeps the shared pool open until the coordinator actually drains',async()=>{
  let releaseTicker!:()=>void,releaseCoordinator!:()=>void;
  const tickerWait=new Promise<void>(resolve=>{releaseTicker=resolve;}),coordinatorWait=new Promise<void>(resolve=>{releaseCoordinator=resolve;});
  factory.ticker.mockImplementation(()=>({tick:vi.fn(),close:vi.fn(()=>tickerWait)}));
  factory.coordinator.mockImplementation(()=>({listEvents:vi.fn(),subscribe:vi.fn(),unsubscribe:vi.fn(),deliverCurrentSlot:vi.fn(),close:vi.fn(()=>coordinatorWait)}));
  const integration=createNativeMcpIntegration(env(),()=>source);if(integration.status!=='on')throw Error('expected on');
  const store=()=>({call:vi.fn(),callWire:vi.fn(),callWireAuthorized:vi.fn(),controlTransaction:vi.fn(),close:vi.fn(async()=>{})});
  const batchStore=store(),scheduledStore=store();
  const runtime=createPostgresReviewerRuntime({REVIEW_POSTGRES_WRITES:'report-only',CURSOR_REVIEW_DATABASE_URL:'postgres://cursor_batch_reviewer:owned-placeholder@localhost/postgres',SCHEDULED_REVIEW_DATABASE_URL:'postgres://grok_second_pass:owned-placeholder@localhost/postgres'},
    {batch:()=>batchStore,scheduled:()=>scheduledStore},{mcp:integration.mcp});
  const coordinator=factory.coordinator.mock.results[0]!.value,ticker=factory.ticker.mock.results[0]!.value;
  const closing=runtime.batch!.close();
  try{
   await new Promise<void>(resolve=>setImmediate(resolve));
   expect(ticker.close).toHaveBeenCalledTimes(1);expect(coordinator.close).toHaveBeenCalledTimes(1);expect(batchStore.close).not.toHaveBeenCalled();
   releaseTicker();await new Promise<void>(resolve=>setImmediate(resolve));expect(batchStore.close).not.toHaveBeenCalled();
  }finally{releaseTicker();releaseCoordinator();await closing;await runtime.scheduled!.close();}
  expect(batchStore.close).toHaveBeenCalledTimes(1);expect(scheduledStore.close).toHaveBeenCalledTimes(1);
 });
});
